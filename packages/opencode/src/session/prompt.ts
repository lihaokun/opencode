import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { Flag } from "@opencode-ai/core/flag/flag"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import path from "path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { usable } from "./overflow"
import { estimateMessages, estimatePayload } from "./summary-budget"
import { Token } from "@/util/token"
import { SessionRestoration } from "./restoration"
import { SessionRevert } from "./revert"
import { Session } from "./session"
import { Todo } from "./todo"
import { Skill } from "@/skill"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"

import { type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import { MAX_STEPS_PROMPT } from "@opencode-ai/core/session/runner/max-steps"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/core/util/error"
import { InstanceStore } from "@/project/instance-store"
import { BackgroundJob } from "@/background/job"
import { SessionProcessor } from "./processor"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { LLM } from "./llm"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "@/tool/shell/id"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, Effect, Exit, Latch, Layer, Option, Scope, Context, Schema, Types } from "effect"
import { CanonicalDirectoryRef, InstanceRef, WorkspaceRef, provideWorkspace } from "@/effect/instance-ref"
import { InstanceState } from "@/effect/instance-state"
import { Runner, RUNNER_INFRASTRUCTURE_ERROR_REF } from "@/effect/runner"
import { AGENT_LIST_TOOL_ID, AGENT_TOOL_ID } from "@/tool/agent"
import { AgentManagement } from "@/agent-management/schema"
import { AgentDelegation } from "@/agent-management/delegation"
import { AgentRun } from "@/agent-management/run"
import { SessionRunState, toLocation, toTargetLocation } from "./run-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { eq } from "drizzle-orm"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionReminders } from "./reminders"
import { StepTail } from "./step-tail"
import { AgentTree } from "@/agent-management/tree"
import { SessionTools } from "./tools"
import { LLMEvent } from "@opencode-ai/llm"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const decodeMessageInfo = Schema.decodeUnknownExit(SessionV1.Info)
const decodeMessagePart = Schema.decodeUnknownExit(SessionV1.Part)
const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

function mcpResourceBase64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatMcpResourceBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

function isOrphanedInterruptedTool(part: SessionV1.ToolPart) {
  // cleanup() marks abandoned tool_use blocks this way after retries/aborts.
  // They are not pending work and must not trigger an assistant-prefill request.
  return part.state.status === "error" && part.state.metadata?.interrupted === true
}

export interface Interface {
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (input: PromptInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  /**
   * Send a message to a session and return without waiting for it — the whole
   * of what `prompt_async` means, routing included.
   *
   * There are two halves to that: the fork, so a one-way message does not block
   * on the target's turn, and the switch to the target session's own instance,
   * so it runs with its own directory, config, agents and permissions. Taking
   * only the fork leaves the target executing inside the sender's instance,
   * reading and writing in the wrong project. Both callers — the HTTP handler
   * and agent_send — go through here so neither can take half again.
   */
  readonly deliverAsync: (input: PromptInput, identity?: "current") => Effect.Effect<void>
  readonly loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
  readonly command: (input: CommandInput) => Effect.Effect<SessionV1.WithParts, Image.Error>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agentTree = yield* AgentTree.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const todos = yield* Todo.Service
    const skills = yield* Skill.Service
    const permission = yield* Permission.Service
    const fsys = yield* FSUtil.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service
    const background = yield* BackgroundJob.Service
    const { db } = database
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        prompt: (input: PromptInput) => prompt(input).pipe(Effect.catch(Effect.die)),
        deliverAsync: (input: PromptInput, identity?: "current") => deliverAsync(input, identity),
      } satisfies AgentManagement.AgentPromptOps
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* Effect.logInfo("cancel", { "session.id": sessionID })
      yield* state.cancel(sessionID)
    })

    // provideTargetInstance
    const provideTargetInstance = <A, E>(target: Session.Info, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.gen(function* () {
        const here = yield* InstanceState.context
        const effectiveWs = Flag.OPENCODE_WORKSPACE_ID
          ? WorkspaceV2.ID.make(Flag.OPENCODE_WORKSPACE_ID)
          : target.workspaceID
        const scoped = provideWorkspace(effectiveWs, effect.pipe(Effect.provideService(CanonicalDirectoryRef, undefined)))
        if (target.directory === here.directory) return yield* scoped
        const store = yield* Effect.serviceOption(InstanceStore.Service)
        if (Option.isNone(store)) {
          return yield* Effect.die(
            new Error(
              `cannot deliver to session ${target.id}: it belongs to ${target.directory}, this instance is ${here.directory}, and no InstanceStore is available to switch`,
            ),
          )
        }
        return yield* store.value.provide({ directory: target.directory }, scoped)
      })

    // deliverAsync
    const deliverAsync = Effect.fn("SessionPrompt.deliverAsync")(function* (input: PromptInput, identity?: "current") {
      const fallbackLocation = toLocation(yield* InstanceRef, yield* WorkspaceRef)
      let handedOff = false
      yield* Effect.gen(function* () {
        const here = yield* InstanceState.context
        const target = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
        const targetLocation = toTargetLocation(target, here)
        const wrapped = provideTargetInstance(
          target,
          prompt(input, identity).pipe(
            Effect.asVoid,
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause) && !Cause.hasDies(cause),
              (cause) =>
                Effect.gen(function* () {
                  yield* Effect.logError("async delivery failed", { sessionID: input.sessionID, cause })
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
                  })
                }),
            ),
          ),
        )
        yield* state.trackDelivery(input.sessionID, wrapped, targetLocation)
        handedOff = true
      }).pipe(
        Effect.onError((cause) =>
          Effect.gen(function* () {
            if (handedOff) return
            const owner = yield* DrainGuard.ActiveDrainOwner
            if (
              Cause.hasInterruptsOnly(cause) &&
              (owner?.isExplicitlyCancelled?.() === true || state.isCancellingSession(input.sessionID))
            ) {
              return
            }
            events.publishSync(
              SessionV1.Event.Error,
              {
                sessionID: input.sessionID,
                error: new NamedError.Unknown({
                  message: Runner.safeCausePretty(cause),
                  ref: RUNNER_INFRASTRUCTURE_ERROR_REF,
                }).toObject(),
              },
              fallbackLocation ? { location: fallbackLocation } : undefined,
            )
          }),
        ),
      )
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return
          if (seen.has(name)) return
          seen.add(name)

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: SessionV1.WithParts[]
      providerID: ProviderV2.ID
      modelID: ModelV2.ID
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const real = (m: SessionV1.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const idx = input.history.findIndex(real)
      if (idx === -1) return
      if (input.history.filter(real).length !== 1) return

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is SessionV1.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      const mdl = ag.model
        ? yield* provider.getModel(ag.model.providerID, ag.model.modelID)
        : ((yield* provider.getSmallModel(input.providerID)) ??
          (yield* provider.getModel(input.providerID, input.modelID)))
      const msgs = onlySubtasks
        ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
        : yield* MessageV2.toModelMessagesEffect(context, mdl)
      const text = yield* llm
        .stream({
          agent: ag,
          user: firstInfo,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.session.id,
          retries: 2,
          messages: [{ role: "user", content: "Generate a title for this conversation:\n" }, ...msgs],
        })
        .pipe(
          Stream.filter(LLMEvent.is.textDelta),
          Stream.map((e) => e.text),
          Stream.mkString,
          Effect.orDie,
        )
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) return
      const t = cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
      yield* sessions
        .setTitle({ sessionID: input.session.id, title: t })
        .pipe(Effect.catchCause((cause) => Effect.logError("failed to generate title", { error: Cause.squash(cause) })))
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: SessionV1.SubtaskPart
      model: Provider.Model
      lastUser: SessionV1.User
      sessionID: SessionID
      session: Session.Info
      msgs: SessionV1.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { agent: agentTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      const assistantMessage: SessionV1.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: SessionV1.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: AGENT_TOOL_ID,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      // `command` is display-only and stays in the part's recorded input; the
      // tool itself has no such parameter.
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: AGENT_TOOL_ID, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${task.agent}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
        DrainGuard.markHandledBusinessError(error)
        throw error
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* agentTool
        .execute(taskArgs, {
          agent: task.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          // notifyOnFinish is false only for a command subtask, which waits on
          // the delegation below. Registering the automatic watcher as well
          // would give the parent two messages for one delegation, and the
          // automatic one would wake it a second time.
          extra: { bypassAgentCheck: true, promptOps, notifyOnFinish: !task.command },
          messages: msgs,
          metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies SessionV1.ToolPart)
            }),
          ask: (req: any) =>
            permission
              .ask({
                ...req,
                sessionID,
                ruleset: Permission.merge(taskAgent.permission, session.permission ?? []),
              })
              .pipe(Effect.orDie),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            return Effect.logError("subtask execution failed", {
              error,
              agent: task.agent,
              description: task.description,
            })
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies SessionV1.ToolPart)
              }
            }),
          ),
        )

      // A command subtask has to summarise what the subagent concluded, and the
      // agent tool returns as soon as the delegation is registered — its output
      // is "Started …". So this one internal caller waits on the same
      // delegation. The tool the model sees is unchanged: still asynchronous,
      // still returns immediately.
      let awaited: { output: string } | { error: string } | undefined
      const childSessionID = (result?.metadata as { sessionId?: string } | undefined)?.sessionId
      if (task.command && result) {
        if (!childSessionID) {
          // Creation itself failed — an unavailable worktree, an unknown agent
          // type, a rejected name — so there is no child session and no job.
          // Waiting on an id that was never started returns no info rather than
          // an error, which would leave every branch below unmatched and turn a
          // clear failure into a silent hang.
          awaited = { error: result.output }
        } else {
          const settled = yield* background.wait({ id: childSessionID }).pipe(
            // A command subtask has no purpose once the command is cancelled,
            // and leaving the subagent running with nobody to receive its result
            // is pure waste. Cancelling the job interrupts its fiber, which is
            // what reaches the child's own prompt through the onInterrupt that
            // startDelegation already installs — the parent's own interruption
            // does not reach it by itself.
            Effect.onInterrupt(() => background.cancel(childSessionID).pipe(Effect.asVoid)),
          )
          const info = settled.info
          if (info?.status === "completed") awaited = { output: info.output ?? "" }
          else if (info?.status === "error") awaited = { error: info.error ?? "Agent failed" }
          else awaited = { error: `Agent cancelled: ${task.description}` }
        }
      }

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: AGENT_TOOL_ID, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        // For a command subtask the part carries the subagent's own result, not
        // the confirmation that it started.
        if (awaited && "error" in awaited) {
          yield* sessions.updatePart({
            ...part,
            state: {
              status: "error",
              error: awaited.error,
              time: { start: part.state.time.start, end: Date.now() },
              metadata: result.metadata,
              input: part.state.input,
            },
          } satisfies SessionV1.ToolPart)
        } else {
          yield* sessions.updatePart({
            ...part,
            state: {
              status: "completed",
              input: part.state.input,
              title: result.title,
              metadata: result.metadata,
              output: awaited ? awaited.output : result.output,
              attachments,
              time: { ...part.state.time, end: Date.now() },
            },
          } satisfies SessionV1.ToolPart)
        }
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies SessionV1.ToolPart)
      }

      if (!task.command) return
      // Only a completed delegation gets summarised. On a failure or a
      // cancellation the part above already carries everything there is to say,
      // and asking for a summary would point the parent at a result that does
      // not exist.
      if (awaited === undefined || "error" in awaited) return

      const summaryUserMsg: SessionV1.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the agent result above and continue with your task.",
        synthetic: true,
      } satisfies SessionV1.TextPart)
    })

    // outermost uninterruptibleMask on shellImpl to avoid span wrapper yield before ready preparation
    const shellImpl = (input: ShellInput, ready?: Latch.Latch) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd } = yield* Effect.gen(function* () {
            const ctx = yield* InstanceState.context
            const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              DrainGuard.markHandledBusinessError(error)
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
            const userMsg: SessionV1.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: SessionV1.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: SessionV1.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            const started = Date.now()
            const part: SessionV1.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            return { msg, part, cwd: ctx.directory }
          }).pipe(Effect.ensuring(markReady))

          const cfg = yield* config.get()
          const sh = Shell.preferred(cfg.shell)
          const args = Shell.args(sh, input.command, cwd)
          let output = ""
          let aborted = false
          let exitCode: number | undefined

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (aborted) {
                output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
              }
              const completed = Date.now()
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output, ...(exitCode !== undefined ? { exit: exitCode } : {}) },
                  output,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              yield* Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                Effect.gen(function* () {
                  output += chunk
                  if (part.state.status === "running") {
                    part.state.metadata = { output }
                    yield* sessions.updatePart(part)
                  }
                }),
              )
              return yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          // Record the process exit code so the replay projection can surface
          // non-zero exits for `!` commands the same way it does for the bash tool.
          if (Exit.isSuccess(exit)) exitCode = exit.value
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }).pipe(Effect.withSpan("SessionPrompt.shellImpl")),
      )

    // getModel markHandledBusinessError while preserving mixed Cause reasons
    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderV2.ID,
      modelID: ModelV2.ID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* events.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
        DrainGuard.markHandledBusinessError(err)
        const remaining = exit.cause.reasons.filter(
          (r) => !(Cause.isFailReason(r) && r.error === err) && !(Cause.isDieReason(r) && r.defect === err),
        )
        const combined = remaining.reduce<Cause.Cause<never>>(
          (acc, r) => Cause.combine(acc, Cause.isFailReason(r) ? Cause.die(r.error) : Cause.fromReasons([r])),
          Cause.die(err),
        )
        return yield* Effect.failCause(combined)
      }
      if (exit.cause.reasons.length === 0) return yield* Effect.die(err)
      const combined = exit.cause.reasons.reduce<Cause.Cause<never>>(
        (acc, r) => Cause.combine(acc, Cause.isFailReason(r) ? Cause.die(r.error) : Cause.fromReasons([r])),
        Cause.empty,
      )
      return yield* Effect.failCause(combined)
    })

    const currentModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const current = yield* db
        .select({ model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (current?.model) {
        return {
          providerID: ProviderV2.ID.make(current.model.providerID),
          modelID: ModelV2.ID.make(current.model.id),
          ...(current.model.variant && current.model.variant !== "default" ? { variant: current.model.variant } : {}),
        }
      }
      const match = yield* sessions
        .findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel().pipe(Effect.orDie)
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (
      request: PromptInput,
      target?: Session.Info,
    ) {
      const input = target
        ? {
            ...request,
            agent: target.agent,
            model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
            variant: target.model?.variant === "default" ? undefined : target.model?.variant,
          }
        : request
      const checkCancelled = yield* state.getAdmissionCancelCheck(input.sessionID)
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        DrainGuard.markHandledBusinessError(error)
        throw error
      }

      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !target && !input.variant && ag.variant && same
          ? yield* provider
              .getModel(model.providerID, model.modelID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined
      const variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)

      const info: SessionV1.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
      }

      // A completion observes the session identity. It must never write an old
      // observation over a user selection, including a switch during delivery.
      const current = target ?? (yield* sessions.get(input.sessionID).pipe(Effect.orDie))
      if (
        !target &&
        (current.agent !== info.agent ||
          current.model?.providerID !== info.model.providerID ||
          current.model?.id !== info.model.modelID ||
          (current.model?.variant === "default" ? undefined : current.model?.variant) !== info.model.variant)
      ) {
        yield* sessions.setAgentModel({
          sessionID: input.sessionID,
          agent: info.agent,
          model: {
            id: info.model.modelID,
            providerID: info.model.providerID,
            variant: info.model.variant ?? "default",
          },
          time: info.time.created,
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends SessionV1.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<SessionV1.Part>): SessionV1.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<SessionV1.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            yield* Effect.logInfo("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<SessionV1.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if (!c || typeof c !== "object") continue
                if ("text" in c && typeof c.text === "string" && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && typeof c.blob === "string" && c.blob) {
                  const mime = "mimeType" in c && typeof c.mimeType === "string" ? c.mimeType : part.mime
                  const filename = "uri" in c && typeof c.uri === "string" ? c.uri : part.filename
                  const size = mcpResourceBase64Size(c.blob)
                  if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) is not a supported attachment type]`,
                    })
                    continue
                  }
                  if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
                    pieces.push({
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
                    })
                    continue
                  }
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary MCP resource attached: ${filename ?? uri} (${mime})]`,
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "file",
                    mime,
                    filename,
                    url: `data:${mime};base64,${c.blob}`,
                  })
                }
              }
            } else {
              const error = Cause.squash(exit.cause)
              yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              yield* Effect.logInfo("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<SessionV1.Part>[] = [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read file", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  yield* Effect.logError("failed to read directory", { error, filepath })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* events.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate(AGENT_TOOL_ID, part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the agent tool with subagent_type: " +
                part.name +
                hint,
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: "unbounded" }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )

      yield* Effect.suspend(() =>
        checkCancelled()
          ? Effect.interrupt
          : plugin.trigger(
              "chat.message",
              {
                sessionID: input.sessionID,
                agent: input.agent,
                model: input.model,
                messageID: input.messageID,
                variant: input.variant,
              },
              { message: info, parts: resolvedParts },
            ),
      )

      const parts = yield* Effect.forEach(resolvedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? Effect.suspend(() =>
              checkCancelled()
                ? Effect.interrupt
                : image.normalize(part).pipe(
                    Effect.catchIf(
                      (error) => error instanceof Image.ResizerUnavailableError,
                      () => Effect.succeed(part),
                    ),
                  ),
            )
          : Effect.succeed(part),
      )

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        yield* Effect.logError("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      for (const [index, part] of parts.entries()) {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) continue
        yield* Effect.logError("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      }

      // atomic persistence boundary T_persist
      yield* state.beginPersistence(input.sessionID, () =>
        Effect.gen(function* () {
          yield* sessions.updateMessage(info)
          for (const part of parts) yield* sessions.updatePart(part)
        }),
      )

      return { info, parts }
    }, Effect.scoped)

    // promptImpl with single admission S1a, cancellation checkpoints, and noReply terminal boundary
    const promptImpl = Effect.fn("SessionPrompt.prompt")(function* (
      input: PromptInput,
      identity?: "current",
      skipAdmission = false,
    ): Effect.fn.Return<SessionV1.WithParts, Image.Error> {
      const body = Effect.gen(function* () {
        const checkCancelled = yield* state.getAdmissionCancelCheck(input.sessionID)
        const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
        yield* Effect.suspend(() => (checkCancelled() ? Effect.interrupt : revert.cleanup(session)))
        const message = yield* createUserMessage(input, identity === "current" ? session : undefined)
        yield* Effect.suspend(() => (checkCancelled() ? Effect.interrupt : sessions.touch(input.sessionID)))

        const permissions: PermissionV1.Rule[] = []
        for (const [t, enabled] of Object.entries(input.tools ?? {})) {
          permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
        }
        if (permissions.length > 0) {
          session.permission = permissions
          yield* Effect.suspend(() =>
            checkCancelled()
              ? Effect.interrupt
              : sessions.setPermission({ sessionID: session.id, permission: permissions }),
          )
        }

        if (input.noReply === true) {
          return yield* Effect.suspend(() => (checkCancelled() ? Effect.interrupt : Effect.succeed(message)))
        }
        return yield* Effect.suspend(() => (checkCancelled() ? Effect.interrupt : loop({ sessionID: input.sessionID })))
      })
      if (skipAdmission) return yield* body
      return yield* state.withPromptAdmission(input.sessionID, input.messageID, body)
    })

    const prompt: (input: PromptInput, identity?: "current") => Effect.Effect<SessionV1.WithParts, Image.Error> = (
      input,
      identity,
    ) => promptImpl(input, identity, false)

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    // The stop hook (issue #81; subplan agentmgmt-2-run-state §5.1.2): asked when
    // the model gave a final answer, before the run settles. "continue" means
    // a plugin blocked the stop and its reason is now the next user message;
    // "exit" means the run may end. Runs that end on an error, a refusal, a
    // truncation, an interruption or the step limit never get here.
    type StopDecision = { decision: "allow" | "block"; reason?: string }
    // A fresh object per call: plugins mutate it in place.
    const allow = (): StopDecision => ({ decision: "allow" })
    const stopGate = Effect.fn("SessionPrompt.stopGate")(function* (input: {
      sessionID: SessionID
      parentID: SessionID | undefined
      user: SessionV1.User
      message: SessionV1.WithParts
      continuations: number
      cap: number
      lastStepReached: boolean
    }) {
      // Step S1: the configured step limit is a hard edge; a block would need
      // one more step past it.
      if (input.lastStepReached) {
        yield* Effect.logInfo("stop hook skipped at step limit", { "session.id": input.sessionID })
        return "exit" as const
      }
      // Step S2: the cap on consecutive continuations; a cap of 0 never asks.
      if (input.continuations >= input.cap) {
        yield* Effect.logInfo("stop hook cap reached", {
          "session.id": input.sessionID,
          continuations: input.continuations,
        })
        return "exit" as const
      }
      // Step S3: a plugin that throws cannot be repaired from here, so its
      // failure allows the stop. Plugins share the output; the last write wins.
      const output = yield* plugin
        .trigger(
          "experimental.session.stop",
          {
            sessionID: input.sessionID,
            parentID: input.parentID,
            agent: input.user.agent,
            message: input.message,
            continuations: input.continuations,
          },
          allow(),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logError("stop hook failed", { "session.id": input.sessionID, cause }).pipe(Effect.as(allow())),
          ),
        )
      // Step S4: allow, or a block with nothing to say, ends the run.
      if (output.decision !== "block") return "exit" as const
      const reason = output.reason?.trim() ?? ""
      if (reason.length === 0) {
        yield* Effect.logWarning("stop hook blocked without a reason", { "session.id": input.sessionID })
        return "exit" as const
      }
      // Step S5: the reason becomes the next user message, synthetic like the
      // compaction continue message, and the same run goes on. It keeps the
      // turn's own system text and tool switches: the request reads both off
      // the latest user message, so dropping them here would change the
      // system and the tool set for the rest of the run.
      const now = Date.now()
      const message = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: now },
        agent: input.user.agent,
        model: input.user.model,
        ...(input.user.system === undefined ? {} : { system: input.user.system }),
        ...(input.user.tools === undefined ? {} : { tools: input.user.tools }),
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: message.id,
        sessionID: input.sessionID,
        type: "text",
        text: reason,
        synthetic: true,
        metadata: { kind: AgentManagement.STOP_HOOK_METADATA_KIND, reason },
        time: { start: now, end: now },
      })
      yield* Effect.logInfo("stop hook blocked", {
        "session.id": input.sessionID,
        continuations: input.continuations + 1,
      })
      return "continue" as const
    })

    // Step S14: the view and agent_list expose the same thing, so a session
    // denied the tool is not handed it by another route — merged the way
    // tools.ts merges it. Any failure drops the section and keeps the step.
    const subagentView = Effect.fn("SessionPrompt.subagentView")(function* (input: {
      session: Session.Info
      agent: Agent.Info
      now: number
      windowStart: number
    }) {
      const ruleset = Permission.merge(input.agent.permission ?? [], input.session.permission ?? [])
      if (Permission.evaluate(AGENT_LIST_TOOL_ID, "*", ruleset).action === "deny") return undefined
      return yield* Effect.gen(function* () {
        const children = yield* StepTail.collectSubagents({ sessions, status, parentID: input.session.id })
        return StepTail.renderSubagents({
          now: input.now,
          children,
          windowStart: input.windowStart,
          viewer: input.session.id,
        })
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("subagent view dropped", { "session.id": input.session.id, cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      )
    })

    const runLoop: (
      sessionID: SessionID,
      viewState: { previousStepStart?: number },
    ) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID, viewState: { previousStepStart?: number }) {
        const ctx = yield* InstanceState.context
        let structured: unknown
        let step = 0
        const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
        // This bounds one in-memory overflow-recovery episode and intentionally resets with this runLoop.
        let compactionToken: "none" | "compacted" | "skip" = "none"
        // Assistants this loop created. If the newest assistant belongs to the
        // latest turn but was not created here, another loop is answering this
        // turn right now (two loops on one session, #85) — starting a step on
        // top of it would feed the model its own placeholder output as
        // history. Second line of defense: the runner-level fixes make the
        // parallel loops unreachable; this only bounds the damage if they
        // ever regress. Breaking is safe for message consumption: the loop
        // that owns the turn re-reads messages at the top of every iteration
        // and consumes whatever lands.
        const ownAssistants = new Set<MessageID>()
        // Step-to-step repeat counting for the step tail. Scoped to this run on
        // purpose: a repeat across runs may be the agent's own choice.
        let previousStep: StepTail.StepSignature | undefined
        let repeat = StepTail.NO_REPEAT
        // Stop hook state. The count is cleared at the top of the loop by any
        // user message the hook did not write, and below by a tool call.
        let continuations = 0
        let lastStepReached = false
        const stopHookCap = (yield* config.get()).stop_hook_block_cap ?? 8
        // Step S15: the time of the previous view the model read bounds this
        // view's window; on the first step that is the run's start. Moved only
        // once a step's response is in: an iteration without a view
        // (compaction, a subtask), a step the overflow check withdrew before
        // sending and one the provider rejected all leave it alone, or a long
        // one would hide what ended during the step before it.
        // The work owns this state: an ordinary re-arm calls runLoop again
        // without starting a new logical run or discarding its previous view.
        viewState.previousStepStart ??= Date.now()

        while (true) {
          yield* status.set(sessionID, { type: "busy" })
          yield* Effect.logInfo("loop", { "session.id": sessionID, step })

          let msgs = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
            Effect.provideService(Database.Service, database),
          )

          const { user: lastUser, assistant: lastAssistant, finished: lastFinished, tasks } = MessageV2.latest(msgs)

          if (!lastUser) throw new Error("No user message found in stream. This should never happen.")

          // Step S6: a user message the hook did not write is a new stop
          // attempt, whether a re-arm consumed it or it landed mid-run and is
          // read here; only the hook's own continuation carries the count.
          const continuation = msgs
            .findLast((msg) => msg.info.id === lastUser.id)
            ?.parts.some(
              (part) => part.type === "text" && part.metadata?.kind === AgentManagement.STOP_HOOK_METADATA_KIND,
            )
          if (!continuation) continuations = 0

          const lastAssistantBelongsToLatestTurn =
            lastAssistant !== undefined &&
            (lastAssistant.parentID === lastUser.id || MessageV2.compareChronology(lastUser, lastAssistant) < 0)

          if (lastAssistant?.error && lastAssistantBelongsToLatestTurn) {
            yield* Effect.logInfo("exiting loop after assistant error", {
              "session.id": sessionID,
              messageID: lastAssistant.id,
              error: lastAssistant.error.name,
            })
            break
          }

          const lastAssistantMsg = msgs.findLast(
            (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
          )
          // Some providers return "stop" even when the assistant message contains
          // tool calls. Keep the loop running so tool results can be sent back to
          // the model, but ignore cleanup-marked interrupted orphans.
          const hasToolCalls =
            lastAssistantMsg?.parts.some(
              (part) => part.type === "tool" && !part.metadata?.providerExecuted && !isOrphanedInterruptedTool(part),
            ) ?? false
          // Step S6: a tool call resets the stop hook's continuation count.
          if (hasToolCalls) continuations = 0

          if (
            lastAssistant?.finish &&
            !["tool-calls", "unknown"].includes(lastAssistant.finish) &&
            !hasToolCalls &&
            lastAssistantBelongsToLatestTurn
          ) {
            const orphan = lastAssistantMsg?.parts.find(
              (part): part is SessionV1.ToolPart => part.type === "tool" && isOrphanedInterruptedTool(part),
            )
            if (orphan) {
              yield* Effect.logWarning("loop exit with orphaned interrupted tool", {
                "session.id": sessionID,
                messageID: lastAssistant.id,
                tool: orphan.tool,
                callID: orphan.callID,
              })
            }
            if (lastAssistantMsg) {
              const gate = yield* stopGate({
                sessionID,
                parentID: session.parentID,
                user: lastUser,
                message: lastAssistantMsg,
                continuations,
                cap: stopHookCap,
                lastStepReached,
              })
              if (gate === "continue") {
                continuations += 1
                continue
              }
            }
            yield* Effect.logInfo("exiting loop", { "session.id": sessionID })
            break
          }

          // An unfinished assistant newer than anything this loop created:
          // another loop is mid-flight on this turn. Do not stack a step onto
          // it — see the ownAssistants note above. Skipped on the first
          // iteration: a freshly started loop legitimately takes over an
          // unfinished assistant left by a shell command (no finish until an
          // LLM round exists), and after this loop has produced work, only a
          // genuinely parallel loop can own a newer one.
          if (
            step > 0 &&
            lastAssistant &&
            !lastAssistant.finish &&
            lastAssistantBelongsToLatestTurn &&
            !ownAssistants.has(lastAssistant.id)
          ) {
            yield* Effect.logWarning("loop exit: another loop is answering the latest turn", {
              "session.id": sessionID,
              step,
              messageID: lastAssistant.id,
            })
            break
          }

          step++
          if (step === 1)
            yield* title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: msgs,
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID)
          const task = tasks.pop()

          if (task?.part.type === "subtask") {
            yield* handleSubtask({ task: task.part, model, lastUser, sessionID, session, msgs })
            continue
          }

          if (task?.part.type === "compaction") {
            // Anchor the summary to the message carrying the marker, not the
            // latest user message: anything landing while the summary request
            // runs (a human prompt, a subagent's notice, a watchdog) must not
            // steal the parentID — a summary parked on the wrong message never
            // satisfies filterCompacted, so the next step re-compacts the full
            // history again (#77).
            const result = yield* compaction.process({
              messages: msgs,
              parentID: task.message.id,
              sessionID,
              auto: task.part.auto,
              overflow: task.part.overflow,
            })
            // Restoration is injected here and only here — the single point
            // where every compaction entry (overflow guard, processor
            // reactive, HTTP summarize, manual) settles. Snapshot semantics:
            // it reads the disk as of the compaction moment, once per
            // compaction; it is not re-run per model step.
            if (result === "continue") {
              if (task.part.overflow) compactionToken = "compacted"
              const latest = yield* sessions.findMessage(sessionID, (m) => m.info.role === "user").pipe(Effect.orDie)
              const activeUser = Option.isSome(latest) && latest.value.info.role === "user" ? latest.value.info : lastUser
              const activeModel =
                activeUser.model.providerID === model.providerID && activeUser.model.modelID === model.id
                  ? model
                  : yield* getModel(activeUser.model.providerID, activeUser.model.modelID, sessionID)
              const anchorUser = task.part.request_user_id ?? task.part.protected_from
              const fixedInputTokens =
                !anchorUser || anchorUser === activeUser.id ? (task.part.fixed_input_tokens ?? 0) : 0
              const cfg = yield* config.get()
              const usablePrimary = usable({ cfg, model: activeModel, outputTokenMax: flags.outputTokenMax })
              const maxBudgetTokens =
                activeModel.limit.context > 0 && usablePrimary > 0
                  ? yield* Effect.gen(function* () {
                      const projected = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
                        Effect.provideService(Database.Service, database),
                      )
                      // Step P8 retires prior active restoration parts before writing the new
                      // block, so exclude them when measuring post-compaction headroom.
                      const modelMessages = yield* MessageV2.toModelMessagesEffect(
                        projected.map(SessionRestoration.withoutRestoration),
                        activeModel,
                      )
                      const messagesTokens = Math.max(
                        estimateMessages(modelMessages),
                        Token.estimate(JSON.stringify(modelMessages)),
                      )
                      const headroom = usablePrimary - fixedInputTokens - messagesTokens - 256
                      return restorationBudgetCap(headroom)
                    })
                  : undefined
              // Step P1 (comprec-1): trigger — inject exactly once inside the
              // compaction task arm after process returns continue (B6).
              yield* SessionRestoration.apply({ sessionID, maxBudgetTokens }).pipe(
                Effect.provideService(Session.Service, sessions),
                Effect.provideService(Agent.Service, agents),
                Effect.provideService(FSUtil.Service, fsys),
                Effect.provideService(Config.Service, config),
                Effect.provideService(Todo.Service, todos),
                Effect.provideService(Skill.Service, skills),
              )
            }
            if (result === "stop") break
            continue
          }

          if (
            lastFinished &&
            lastFinished.summary !== true &&
            (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
          ) {
            yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
            continue
          }

          const agent = yield* agents.get(lastUser.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* events.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            DrainGuard.markHandledBusinessError(error)
            throw error
          }
          const maxSteps = agent.steps ?? Infinity
          const isLastStep = step >= maxSteps
          // Step S6: remembered for the exit branch, which runs at the top of
          // the next iteration where this step's locals are gone.
          if (isLastStep) lastStepReached = true
          msgs = yield* SessionReminders.apply({ messages: msgs, agent, session }).pipe(
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(FSUtil.Service, fsys),
            Effect.provideService(Session.Service, sessions),
          )

          const msg: SessionV1.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
          }
          ownAssistants.add(msg.id)
          yield* sessions.updateMessage(msg)

          const finalizeInterruptedAssistant = Effect.gen(function* () {
            if (msg.time.completed) return
            msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
              providerID: msg.providerID,
              aborted: true,
            })
            msg.time.completed = Date.now()
            yield* sessions.updateMessage(msg)
          })

          const handle = yield* processor
            .create({
              assistantMessage: msg,
              sessionID,
              model,
            })
            .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
            const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
            const currentUserIndex = msgs.findLastIndex((message) => message.info.id === lastUser.id)
            const canCompact = msgs
              .slice(0, Math.max(0, currentUserIndex))
              .some(
                (message) => message.info.role === "user" && !message.parts.some((part) => part.type === "compaction"),
              )
            // The transform hook may remove, reorder, or edit any row in the provider view.
            // Only durable IDs selected for this request can define its eventual recovery.
            const requestUserID = lastUser.id
            const requiredIDs = msgs
              .slice(pendingInputStart(msgs, currentUserIndex))
              .filter(MessageV2.isOriginal)
              .map((m) => m.info.id)
            const promptOps = yield* ops()

            const tools = yield* SessionTools.resolve({
              agent,
              session,
              model,
              processor: handle,
              bypassAgentCheck,
              messages: msgs,
              promptOps,
            }).pipe(
              Effect.provideService(Plugin.Service, plugin),
              Effect.provideService(Permission.Service, permission),
              Effect.provideService(ToolRegistry.Service, registry),
              Effect.provideService(MCP.Service, mcp),
              Effect.provideService(Truncate.Service, truncate),
              Effect.provideService(RuntimeFlags.Service, flags),
            )

            if (lastUser.format?.type === "json_schema") {
              tools["StructuredOutput"] = createStructuredOutputTool({
                schema: lastUser.format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }
            SessionTools.refuseRepeats(tools, { agent, session })

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

            const [skills, env, instructions, mcpInstructions, modelMsgs] = yield* Effect.all([
              sys.skills(agent),
              sys.environment(model),
              instruction.system().pipe(Effect.orDie),
              sys.mcp(agent, session.permission),
              MessageV2.toModelMessagesEffect(msgs, model),
            ])
            const system = [
              ...env,
              ...instructions,
              ...(mcpInstructions ? [mcpInstructions] : []),
              ...(skills ? [skills] : []),
            ]
            const format = lastUser.format ?? { type: "text" as const }
            if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
            const now = Date.now()
            const view = yield* subagentView({
              session,
              agent,
              now,
              windowStart: StepTail.windowStart(now, viewState.previousStepStart ?? now),
            })
            const body = [view, StepTail.renderRepeat(repeat)]
            // The clock rides with any section and never alone (§4.5).
            const tail = StepTail.render(
              body.some((section) => section !== undefined)
                ? [StepTail.renderClock({ now }), ...body]
                : body,
            )
            if (tail) yield* Effect.logInfo("step tail", { "session.id": sessionID, step, text: tail })
            const messages = [
              ...modelMsgs,
              ...(tail ? [StepTail.message(tail)] : []),
              ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS_PROMPT }] : []),
            ]
            const streamInput: LLM.StreamInput = {
              user: lastUser,
              agent,
              permission: session.permission,
              sessionID,
              parentSessionID: session.parentID,
              system,
              messages,
              tools,
              model,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
            }
            const preparedPayload = yield* llm.preparePayload(streamInput)
            const recoveryMarker = Effect.fnUntraced(function* () {
              const fixed = yield* Effect.tryPromise(() => estimatePayload({ ...preparedPayload, messages: [] })).pipe(
                Effect.orElseSucceed(() => undefined),
              )
              const selected = new Set(requiredIDs)
              const durable = yield* MessageV2.filterCompactedEffect(sessionID).pipe(
                Effect.provideService(Database.Service, database),
              )
              const cfg = yield* config.get()
              const stripRestoration = SessionRestoration.restorationConfig(cfg).enabled
              const required = durable
                .filter((row) => selected.has(row.info.id))
                .map((row) => {
                  const stripped = MessageV2.withoutUserMedia(row)
                  return stripRestoration ? SessionRestoration.withoutRestoration(stripped) : stripped
                })
              const size = estimateMessages(yield* MessageV2.toModelMessagesEffect(required, model))
              if (
                model.limit.context > 0 &&
                size + (fixed ?? 0) >= usable({ cfg, model, outputTokenMax: flags.outputTokenMax })
              ) {
                // Steering may have replaced the system/tools while this request was
                // in flight. Its old overhead cannot rule out the new user's request.
                const latest = yield* sessions.findMessage(sessionID, (m) => m.info.role === "user").pipe(Effect.orDie)
                if (Option.isNone(latest) || latest.value.info.id === requestUserID) return undefined
              }
              return {
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: true,
                protectedFrom: requiredIDs[0],
                requestUserID,
                fixedInputTokens: fixed,
              }
            })
            const stopForInput = Effect.fnUntraced(function* () {
              handle.message.error = new SessionV1.ContextOverflowError({
                message: "The required user turn and fixed request context exceed the available input budget",
              }).toObject()
              handle.message.finish = "error"
              handle.message.time.completed = Date.now()
              yield* sessions.updateMessage(handle.message)
              yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
              return "break" as const
            })
            const token = compactionToken
            const resumingOverflow = token === "compacted"
            if (token === "compacted") compactionToken = "skip"
            if (token === "skip") compactionToken = "none"
            const overflow = yield* compaction.willOverflow({ ...preparedPayload, model })
            if (resumingOverflow && model.limit.context > 0) {
              const full = yield* Effect.tryPromise(() => estimatePayload(preparedPayload)).pipe(Effect.option)
              if (
                overflow ||
                (full._tag === "Some" &&
                  full.value >= usable({ cfg: yield* config.get(), model, outputTokenMax: flags.outputTokenMax }))
              )
                return yield* stopForInput()
            }
            if (overflow && canCompact) {
              const marker = yield* recoveryMarker()
              if (!marker) return yield* stopForInput()
              compactionToken = "compacted"
              yield* sessions.removeMessage({ sessionID, messageID: handle.message.id })
              yield* compaction.create(marker)
              return "continue" as const
            }
            if (overflow) compactionToken = "skip"
            const result = yield* handle.process(
              { ...streamInput, preparedPayload },
              { recoverContextOverflow: compactionToken === "none" && canCompact },
            )
            // A finished response has read this view, even if it ends this
            // runLoop (content filtering, length, structured output). A re-arm
            // must continue from this step, not replay an older view's window.
            // Preflight withdrawals and rejected requests have no finish.
            if (handle.message.finish) viewState.previousStepStart = now

            if (handle.message.error?.name === "MessageOutputLengthError" || handle.message.finish === "length") {
              return "break" as const
            }

            if (handle.message.error) return "break" as const

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              // Surface any content-filter finish (e.g. Anthropic stop_reason:
              // refusal) as an error. These turns may have produced no visible
              // output at all — previously the session went idle silently — or
              // partial text that was cut off by the provider's filter.
              if (handle.message.finish === "content-filter") {
                handle.message.error = new SessionV1.ContentFilterError({
                  message: "The response was blocked by the provider's content filter",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* events.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              if (format.type === "json_schema") {
                handle.message.error = new SessionV1.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                return "break" as const
              }
            }

            if (result === "stop") return "break" as const
            // The provider rejected the request as too long: no response finished.
            const rejected = result === "compact" && !handle.message.finish
            if (rejected) {
              const marker = yield* recoveryMarker()
              if (!marker) return yield* stopForInput()
              compactionToken = "compacted"
              yield* sessions.removeMessage({ sessionID, messageID: handle.message.id })
              yield* compaction.create(marker)
              // Only a step whose response finished counts. One withdrawn above for
              // compaction before sending, or rejected by the provider as too long, is
              // not a step (fix doc session-fix-step-tail-repeat-and-agents §3.2).
              return "continue" as const
            }
            if (result === "compact") {
              const fixedInputTokens = yield* Effect.tryPromise(() =>
                estimatePayload({ ...preparedPayload, messages: [] }),
              ).pipe(Effect.orElseSucceed(() => undefined))
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: false,
                requestUserID,
                fixedInputTokens,
              })
            }
            const current = StepTail.signature(
              yield* MessageV2.parts(msg.id).pipe(Effect.provideService(Database.Service, database)),
            )
            repeat = StepTail.nextRepeat(previousStep, current, repeat)
            previousStep = current
            return "continue" as const
          }).pipe(
            Effect.ensuring(instruction.clear(handle.message.id)),
            Effect.onInterrupt(() => finalizeInterruptedAssistant),
          )
          if (outcome === "break") break
          continue
        }

        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        return yield* lastAssistant(sessionID)
      },
    )

    // Re-arm predicate for the run loop: true when the latest user message is
    // newer than the latest assistant, i.e. a turn landed after the loop's last
    // read and would otherwise sit unconsumed once the run goes idle (#32).
    // Read failures fall back to false — the pre-fix behavior. Evaluated as a
    // single indexed row ("is the latest message a user?") — equivalent to the
    // full comparison, and O(1) instead of loading the session (#62): this
    // runs inside finishRun's critical section, so its cost bounds the lock
    // hold time (#85).
    const hasUnconsumedTurn = (sessionID: SessionID) =>
      MessageV2.latestRole(sessionID).pipe(
        Effect.provideService(Database.Service, database),
        Effect.map((role) => role === "user"),
        Effect.catch((error) =>
          Effect.logWarning("re-arm check failed; run will go idle", { "session.id": sessionID, error }).pipe(
            Effect.as(false),
          ),
        ),
      )

    // Step S11: a run opens its record (subplan agentmgmt-2-run-state §5.2.2)
    // and learns which number it owns: the one it opened, or on a re-arm the
    // one it already owned while that is still the open record. Failures are
    // logged and the run goes on without a number: the record is bookkeeping,
    // and a run that cannot write it is still a run — but it owns nothing, so
    // it closes nothing later, and a re-arm of it claims nothing either, not
    // even the leftover it was started over (I5). begin closes a leftover open
    // record as lost on a fresh start and writes nothing for a re-arm over the
    // record it owns.
    const recordRunStart = Effect.fn("SessionPrompt.recordRunStart")(function* (
      sessionID: SessionID,
      parentID: SessionID,
      fresh: boolean,
      own: number | undefined,
    ) {
      return yield* Effect.gen(function* () {
        const parent = yield* sessions.get(parentID)
        const name = parent.metadata?.[AgentManagement.METADATA_AGENT_NAME]
        // The message that woke this run is the latest one, and only its first
        // text part's metadata is read: one row and its parts.
        const latest = (yield* sessions.messages({ sessionID, limit: 1 }))[0]
        const now = Date.now()
        // Read, decided and written under the session's patch lock: the run
        // this one follows may be winding down at this very moment, and
        // neither write may overtake the other's read.
        const result = yield* sessions.updateMetadata({
          sessionID,
          update: (current) => {
            const previous = AgentRun.read(current)
            const next = AgentRun.begin(
              previous,
              now,
              AgentRun.wakeSource({
                number: (previous?.number ?? 0) + 1,
                parent: {
                  id: parentID,
                  ...(typeof name === "string" ? { name } : {}),
                  ...(parent.agent === undefined ? {} : { agent: parent.agent }),
                },
                message: latest,
              }),
              fresh,
              own,
            )
            return next ? { ...current, [AgentManagement.METADATA_AGENT_RUN]: next } : undefined
          },
        })
        const record = AgentRun.read(result.after)
        if (result.after !== result.before) return record?.number
        // Nothing written: a re-arm keeps what it owned while that is the open
        // record; anything else open is not this run's.
        return record !== undefined && record.number === own && record.ended_at === undefined ? own : undefined
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("run record not opened", { "session.id": sessionID, cause }).pipe(Effect.as(undefined)),
        ),
      )
    })

    // Step S12: a run closes the record it owns and hands it to the report, so
    // the report names the run it closes (I6). It never touches another run's
    // record: a cancelled run's wind-down can overlap the next run's start,
    // which has already closed this one as lost and opened its own; and a run
    // whose open write failed owns nothing, however a leftover may look.
    // Either way the report goes out without a run. Ownership is judged and
    // the record written under the same permit, or the overlap above could
    // still land this run's stale row over the next run's open.
    const recordRunEnd = Effect.fn("SessionPrompt.recordRunEnd")(function* (
      sessionID: SessionID,
      outcome: AgentManagement.RunOutcome,
      own: number | undefined,
    ) {
      return yield* Effect.gen(function* () {
        const now = Date.now()
        const result = yield* sessions.updateMetadata({
          sessionID,
          update: (current) => {
            const record = AgentRun.read(current)
            if (own === undefined || !record || record.number !== own) return undefined
            const next = AgentRun.end(record, now, outcome)
            return next ? { ...current, [AgentManagement.METADATA_AGENT_RUN]: next } : undefined
          },
        })
        if (result.after === result.before) {
          yield* Effect.logWarning("run record left alone at run end", {
            "session.id": sessionID,
            outcome,
            own,
            current: AgentRun.read(result.before),
          })
          return undefined
        }
        return AgentRun.read(result.after)
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("run record not closed", { "session.id": sessionID, cause }).pipe(Effect.as(undefined)),
        ),
      )
    })

    const loop: (input: LoopInput) => Effect.Effect<SessionV1.WithParts> = Effect.fn("SessionPrompt.loop")(function* (
      input: LoopInput,
    ) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      const parentID = session.parentID
      const notify = session.metadata?.[AgentManagement.METADATA_AGENT_NOTIFY] === true
      // A subagent's runs are recorded on its session, and reported to its
      // parent when it was created to report. Hooked on the work itself rather
      // than on the idle event: the runner executes the work once per run and
      // re-executes the same work object on a re-arm (H9), whereas idle can be
      // published more than once for one run and also for a session that
      // never ran. `started` lives in this closure for the same reason: the
      // first execution opens a run, every later one continues it (Step S10).
      let started = false
      // The run number this execution owns, for the close: set on every
      // (re)start, undefined when the open write failed.
      let own: number | undefined
      const viewState: { previousStepStart?: number } = {}
      // guardTurn (turn > 1) and subagent onExit shield
      let turn = 0
      const guardTurn = (body: Effect.Effect<SessionV1.WithParts>) =>
        Effect.suspend(() => {
          turn += 1
          const currentTurn = turn
          return body.pipe(
            Effect.onError((cause) =>
              Effect.withFiber((selfFiber) =>
                Effect.gen(function* () {
                  if (currentTurn <= 1) return
                  const owner = yield* DrainGuard.ActiveDrainOwner
                  const hasInfra = DrainGuard.hasUnhandledFailureOrDefect(cause)
                  const hasExtInt = DrainGuard.hasExternalInterrupt(cause, selfFiber.id)
                  if (!hasInfra && !hasExtInt) return
                  if (
                    !hasInfra &&
                    (owner?.isExplicitlyCancelled?.() === true ||
                      state.isCancellingSession(input.sessionID) ||
                      (parentID !== undefined && state.isCancellingSession(parentID)))
                  ) {
                    return
                  }
                  const fallback = toLocation(yield* InstanceRef, yield* WorkspaceRef)
                  events.publishSync(
                    SessionV1.Event.Error,
                    {
                      sessionID: input.sessionID,
                      error: new NamedError.Unknown({
                        message: Runner.safeCausePretty(cause),
                        ref: RUNNER_INFRASTRUCTURE_ERROR_REF,
                      }).toObject(),
                    },
                    fallback ? { location: fallback } : undefined,
                  )
                }),
              ),
            ),
          )
        })
      const work = parentID
        ? guardTurn(
            Effect.gen(function* () {
              const fresh = !started
              started = true
              // Busy before the record opens, or a reader in between sees an
              // open record on an idle session and calls the run cut off (H9b).
              yield* status.set(input.sessionID, { type: "busy" })
              const next = yield* recordRunStart(input.sessionID, parentID, fresh, own)
              // The continuation window can open the next run on this same
              // work object. Only a new record resets its view window.
              if (next !== undefined && next !== own) viewState.previousStepStart = undefined
              own = next
              return yield* runLoop(input.sessionID, viewState)
            }),
          ).pipe(
            Effect.onExit((exit) => {
              let reportHandled = false
              return Effect.gen(function* () {
                // One read of the re-arm predicate for both the record and the
                // report, so they agree on whether this run is over (H10). A
                // message landing between this read and the runner's own is the
                // continuation window: the record closes here, and the re-arm
                // that follows opens the next number (§6, point 16).
                const unconsumed = Exit.isSuccess(exit) && (yield* hasUnconsumedTurn(input.sessionID))
                const outcome = unconsumed ? undefined : classifyExit(input.sessionID, exit, yield* truncate.limits())
                const closed = outcome
                  ? yield* recordRunEnd(input.sessionID, AgentRun.outcomeOf(outcome.kind), own)
                  : undefined
                if (notify) {
                  reportHandled = true
                  yield* reportRunEnd(session, parentID, outcome, closed)
                }
              }).pipe(
                Effect.onError((cause) =>
                  Effect.withFiber((selfFiber) =>
                    Effect.gen(function* () {
                      if (reportHandled) return
                      const owner = yield* DrainGuard.ActiveDrainOwner
                      if (
                        Cause.hasInterruptsOnly(cause) &&
                        (!DrainGuard.hasExternalInterrupt(cause, selfFiber.id) ||
                          owner?.isExplicitlyCancelled?.() === true ||
                          state.isCancellingSession(input.sessionID) ||
                          state.isCancellingSession(parentID))
                      ) {
                        return
                      }
                      const fallback = toLocation(yield* InstanceRef, yield* WorkspaceRef)
                      events.publishSync(
                        SessionV1.Event.Error,
                        {
                          sessionID: input.sessionID,
                          error: new NamedError.Unknown({
                            message: Runner.safeCausePretty(cause),
                            ref: RUNNER_INFRASTRUCTURE_ERROR_REF,
                          }).toObject(),
                        },
                        fallback ? { location: fallback } : undefined,
                      )
                    }),
                  ),
                ),
              )
            }),
          )
        : guardTurn(runLoop(input.sessionID, viewState))
      return yield* state.ensureRunning(
        input.sessionID,
        lastAssistant(input.sessionID),
        work,
        hasUnconsumedTurn(input.sessionID),
      )
    })

    /**
     * Whether this agent or any agent below it is still going. The session
     * itself counts when it owns a running background shell (#53): the shell's
     * completion message wakes it for another turn, so a run that stops while
     * one is running has not finished its work. Descendants count when busy by
     * status, or started as a job that has not reached busy yet: the agent tool
     * registers the job synchronously, and the status flips a few ticks later
     * in the forked fiber, so a parent stopping right after starting one must
     * not read it as finished. Their background shells count the same way.
     */
    const hasLiveDescendant = Effect.fn("SessionPrompt.hasLiveDescendant")(function* (id: SessionID) {
      const members = yield* agentTree.descendants(id, 0)
      const busy = yield* status.list()
      // The session's own agent job (type "agent", id = its SessionID) is still
      // running while reportRunEnd executes inside it, so only shell jobs count
      // for the self side — an agent job is ending by definition here.
      const running = (yield* background.list()).filter(
        (job) => job.status === "running" && (job.type === "shell" || job.id !== id),
      )
      if (running.some((job) => job.metadata?.sessionId === id)) return true
      if (members.length === 0) return false
      if (members.some((member) => busy.has(member.session_id))) return true
      const ids = new Set<string>(members.map((member) => member.session_id))
      return running.some(
        (job) =>
          (typeof job.metadata?.parentSessionId === "string" && ids.has(job.metadata.parentSessionId)) ||
          (typeof job.metadata?.sessionId === "string" && ids.has(job.metadata.sessionId)),
      )
    })

    /**
     * Tells the parent how a subagent's run ended once its subtree is quiet.
     * Cancelled runs say nothing: agent_stop sends its own notice, and a
     * second one here would make two for one stop.
     */
    // reportRunEnd with supervised S3 trackDelivery and pre-handoff error reporting
    const reportRunEnd = Effect.fn("SessionPrompt.reportRunEnd")(function* (
      child: Session.Info,
      parentID: SessionID,
      outcome: AgentDelegation.Outcome | undefined,
      closed: AgentManagement.AgentRun | undefined,
    ) {
      // No outcome: a message landed inside the run's last iteration and the
      // runner starts the next run straight away (#32). The child is not
      // stopping, so there is nothing to report yet; that run reports.
      // passive tree activity replaces explicit delegation settlement events
      if (!outcome) return
      if (outcome.kind === "cancelled") return

      const fallbackLocation = toLocation(yield* InstanceRef, yield* WorkspaceRef)
      let handedOff = false
      yield* Effect.gen(function* () {
        // A stop with one of its own agents still running is not the end of the
        // child's work either: that agent reports to it when it finishes, which
        // wakes it again. The parent hears once the whole subtree is quiet.
        if (yield* hasLiveDescendant(child.id)) return
        const here = yield* InstanceState.context
        const parent = yield* sessions.get(parentID).pipe(Effect.orDie)
        const targetLocation = toTargetLocation(parent, here)
        const description = child.metadata?.[AgentManagement.METADATA_AGENT_DESCRIPTION] ?? child.title
        const name = child.metadata?.[AgentManagement.METADATA_AGENT_NAME]
        const ended = closed ? AgentRun.ended(closed) : undefined
        const suffix = ended ? ` (run ${ended.number}, ended ${AgentRun.formatClock(ended.ended_at)})` : ""
        const summary = `${outcome.kind === "completed" ? "Agent completed" : "Agent failed"}: ${description}${suffix}`
        const work = provideTargetInstance(
          parent,
          prompt({
            sessionID: parentID,
            agent: parent.agent,
            model: parent.model ? { providerID: parent.model.providerID, modelID: parent.model.id } : undefined,
            variant: parent.model?.variant === "default" ? undefined : parent.model?.variant,
            parts: [
              {
                type: "text",
                synthetic: true,
                text: AgentDelegation.renderOutput({
                  sessionID: child.id,
                  state: outcome.kind === "completed" ? "completed" : "error",
                  summary,
                  text: outcome.text,
                  ...(ended ? { run: ended.number, ended: AgentRun.formatInstant(ended.ended_at) } : {}),
                }),
                metadata: {
                  kind: AgentManagement.NOTIFICATION_METADATA_KIND,
                  summary,
                  sender: child.id,
                  ...(typeof name === "string" ? { sender_name: name } : {}),
                  ...(child.agent === undefined ? {} : { sender_agent: child.agent }),
                },
              },
            ],
          }).pipe(
            Effect.asVoid,
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause) && !Cause.hasDies(cause),
              (cause) => Effect.logError("run-end notice failed", { "session.id": child.id, parentID, cause }),
            ),
          ),
        )
        yield* state.trackDelivery(parentID, work, targetLocation)
        handedOff = true
      }).pipe(
        Effect.onError((cause) =>
          Effect.gen(function* () {
            if (handedOff) return
            const owner = yield* DrainGuard.ActiveDrainOwner
            if (
              Cause.hasInterruptsOnly(cause) &&
              (owner?.isExplicitlyCancelled?.() === true ||
                state.isCancellingSession(child.id) ||
                state.isCancellingSession(parentID))
            ) {
              return
            }
            events.publishSync(
              SessionV1.Event.Error,
              {
                sessionID: child.id,
                error: new NamedError.Unknown({
                  message: Runner.safeCausePretty(cause),
                  ref: RUNNER_INFRASTRUCTURE_ERROR_REF,
                }).toObject(),
              },
              fallbackLocation ? { location: fallbackLocation } : undefined,
            )
          }),
        ),
      )
    })

    const shell: (input: ShellInput) => Effect.Effect<SessionV1.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      const ready = yield* Latch.make()
      return yield* state.startShell(
        input.sessionID,
        lastAssistant(input.sessionID),
        shellImpl(input, ready),
        ready,
        hasUnconsumedTurn(input.sessionID),
      )
    })

    // command with single S1a admission, T_shell boundary, and skipAdmission handoff
    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      const body = Effect.gen(function* () {
        const checkCancelled = yield* state.getAdmissionCancelCheck(input.sessionID)
        yield* Effect.logInfo("command", {
          "session.id": input.sessionID,
          command: input.command,
          agent: input.agent,
        })
        const cmd = yield* commands.get(input.command)
        if (!cmd) {
          const available = (yield* commands.list()).map((c) => c.name)
          const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
          const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
          yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
          DrainGuard.markHandledBusinessError(error)
          throw error
        }
        const agentName = cmd.agent ?? input.agent

        const raw = input.arguments.match(argsRegex) ?? []
        const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))
        const templateCommand = yield* Effect.callback<string>((resume) => {
          let settled = false
          Promise.resolve(cmd.template).then(
            (val) => {
              if (settled) return
              settled = true
              resume(Effect.succeed(val))
            },
            (err) => {
              if (settled) return
              settled = true
              resume(Effect.die(err))
            },
          )
          return Effect.sync(() => {
            settled = true
          })
        })
        if (checkCancelled()) return yield* Effect.interrupt

        const placeholders = templateCommand.match(placeholderRegex) ?? []
        let last = 0
        for (const item of placeholders) {
          const value = Number(item.slice(1))
          if (value > last) last = value
        }

        const withArgs = templateCommand.replaceAll(placeholderRegex, (_, index) => {
          const position = Number(index)
          const argIndex = position - 1
          if (argIndex >= args.length) return ""
          if (position === last) return args.slice(argIndex).join(" ")
          return args[argIndex]
        })
        const usesArgumentsPlaceholder = templateCommand.includes("$ARGUMENTS")
        let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

        if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
          template = template + "\n\n" + input.arguments
        }

        const shellMatches = ConfigMarkdown.shell(template)
        if (shellMatches.length > 0) {
          const cfg = yield* Effect.suspend(() => (checkCancelled() ? Effect.interrupt : config.get()))
          const sh = Shell.preferred(cfg.shell)
          const results = yield* Effect.suspend(() =>
            checkCancelled()
              ? Effect.interrupt
              : Effect.promise(async (signal) => {
                  if (checkCancelled() || signal.aborted) return undefined
                  return Promise.all(
                    shellMatches.map(async ([, shellCmd]) => {
                      if (checkCancelled() || signal.aborted) return ""
                      return (await Process.text([shellCmd], { shell: sh, nothrow: true, abort: signal })).text
                    }),
                  )
                }),
          )
          if (results === undefined || checkCancelled()) return yield* Effect.interrupt
          let index = 0
          template = template.replace(bashRegex, () => results[index++])
        }
        template = template.trim()

        const taskModel = yield* Effect.gen(function* () {
          if (cmd.model) return Provider.parseModel(cmd.model)
          if (cmd.agent) {
            const cmdAgent = yield* agents.get(cmd.agent)
            if (cmdAgent?.model) return cmdAgent.model
          }
          if (input.model) return Provider.parseModel(input.model)
          return yield* currentModel(input.sessionID)
        })

        yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

        const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
        if (!agent) {
          const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
          const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
          const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
          yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
          DrainGuard.markHandledBusinessError(error)
          throw error
        }

        const templateParts = yield* resolvePromptParts(template)
        const inputFiles = new Set(
          input.parts?.filter((part) => new URL(part.url).protocol === "file:").map((part) => fileURLToPath(part.url)),
        )
        const uniqueTemplateParts = templateParts.filter(
          (part) => part.type !== "file" || !inputFiles.has(fileURLToPath(part.url)),
        )
        const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
        const parts = isSubtask
          ? [
              {
                type: "subtask" as const,
                agent: agent.name,
                description: cmd.description ?? "",
                command: input.command,
                model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
                prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
              },
            ]
          : [...uniqueTemplateParts, ...(input.parts ?? [])]

        const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
        const userModel = isSubtask
          ? input.model
            ? Provider.parseModel(input.model)
            : yield* currentModel(input.sessionID)
          : taskModel

        yield* Effect.suspend(() =>
          checkCancelled()
            ? Effect.interrupt
            : plugin.trigger(
                "command.execute.before",
                { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
                { parts },
              ),
        )

        return yield* Effect.suspend(() =>
          checkCancelled()
            ? Effect.interrupt
            : promptImpl(
                {
                  sessionID: input.sessionID,
                  messageID: input.messageID,
                  model: userModel,
                  agent: userAgent,
                  parts,
                  variant: input.variant,
                },
                undefined,
                true,
              ),
        )
      })
      const result = yield* state.withPromptAdmission(input.sessionID, input.messageID, body)
      yield* events.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    return Service.of({
      cancel,
      prompt,
      deliverAsync,
      loop,
      shell,
      command,
      resolvePromptParts,
    })
  }),
)

const ModelRef = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(SessionV1.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      SessionV1.TextPartInput,
      SessionV1.FilePartInput,
      SessionV1.AgentPartInput,
      SessionV1.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(SessionV1.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
const bashRegex = /!`([^`]+)`/g
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    SessionStatus.node,
    Session.node,
    Agent.node,
    AgentTree.node,
    Provider.node,
    SessionProcessor.node,
    SessionCompaction.node,
    Plugin.node,
    Command.node,
    Config.node,
    Todo.node,
    Skill.node,
    Permission.node,
    FSUtil.node,
    MCP.node,
    LSP.node,
    ToolRegistry.node,
    Truncate.node,
    Image.node,
    CrossSpawnSpawner.node,
    Instruction.node,
    SessionRunState.node,
    BackgroundJob.node,
    SessionRevert.node,
    SessionSummary.node,
    SystemPrompt.node,
    LLM.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Database.node,
  ],
})

// An ordinary user can steer while another is waiting. Preserve the whole
// unanswered batch; a synthetic continue can also be working for an input
// retained by an earlier compaction. Resolve those original IDs in this view.
export function pendingInputStart(messages: SessionV1.WithParts[], current: number) {
  const marker = messages[0]?.parts.some((p) => p.type === "compaction") ? messages[0] : undefined
  const inherited = new Set<string>()
  let start = current
  for (let i = current; i >= 0; i--) {
    const row = messages[i]!
    const hasToolCalls =
      row.info.role === "assistant" &&
      row.parts.some(
        (part) => part.type === "tool" && !part.metadata?.providerExecuted && !isOrphanedInterruptedTool(part),
      )
    if (
      row.info.role === "assistant" &&
      !row.info.summary &&
      !row.info.error &&
      row.info.finish &&
      !["tool-calls", "unknown"].includes(row.info.finish) &&
      !hasToolCalls
    )
      break
    if (marker && MessageV2.compareChronology(row.info, marker.info) <= 0) break
    if (row.info.role !== "user" || !MessageV2.isOriginal(row)) continue
    const control = row.parts.find((p) => p.type === "text" && p.synthetic && p.metadata?.compaction_continue)
    if (control?.type === "text") {
      if (typeof control.metadata?.protected_from === "string") inherited.add(control.metadata.protected_from)
      continue
    }
    start = i
  }
  const original = inherited.size
    ? messages.findIndex((row) => row.info.role === "user" && inherited.has(row.info.id))
    : -1
  return original >= 0 ? Math.min(start, original) : start
}

// Convert remaining token headroom into the largest /4 restoration budget B
// whose rendered ceiling fits both /3 estimateMessages and /4 JSON willOverflow.
export function restorationBudgetCap(headroom: number) {
  const cap4 = Math.floor((Math.floor(headroom) * 3) / 4)
  if (cap4 <= 128) return 0
  if (cap4 <= 256) return cap4 - 128
  if (cap4 <= 4000) return Math.floor(cap4 / 2)
  return cap4 - 2000
}

/**
 * The outcome of a run from its exit. A success is classified like a delegation
 * result; an interrupt is a cancellation; anything else is a defect inside the
 * run loop, reported as a failure so the parent is not left waiting.
 */
function classifyExit(
  sessionID: SessionID,
  exit: Exit.Exit<SessionV1.WithParts>,
  limits: AgentDelegation.Limits,
): AgentDelegation.Outcome {
  if (Exit.isSuccess(exit)) return AgentDelegation.classify(exit.value, sessionID, limits)
  if (Cause.hasInterruptsOnly(exit.cause)) return { kind: "cancelled" }
  return {
    kind: "failed",
    text: AgentDelegation.formatSubagentFailure(Cause.pretty(exit.cause), sessionID, limits),
  }
}

export * as SessionPrompt from "./prompt"
