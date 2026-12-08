import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Session } from "./session"
import { SessionID, MessageID, PartID } from "./schema"
import { Provider } from "@/provider/provider"
import { MessageV2 } from "./message-v2"
import { LLM } from "./llm"
import {
  estimatePayload,
  estimateMessages,
  calibratedInput,
  recoveryBoundaries,
  providerGap,
  providerInputFloor,
  truncateUtf16Safe,
  FAILED_ASSISTANT_TEXT_MAX_CHARS,
  compactionFingerprint,
  splitsPair,
  planProgressiveChunk,
  PROGRESSIVE_CHUNK_SAFETY_RATIO,
  UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS,
  MIN_CHUNK_BUDGET_TOKENS,
  MAX_TOTAL_CHUNKS_PER_MARKER,
  shrinkChunkBudget,
  CHUNK_SHRINK_FACTOR,
  COMPACTION_EXHAUSTED_REASONS,
  COMPACTION_RECOVERY_MODES,
  COMPACTION_CANDIDATE_VERDICTS,
  type SerializedUnit,
} from "./summary-budget"
import { isContextOverflowFailure, Usage } from "@opencode-ai/llm"
import { Token } from "@/util/token"
import { SessionProcessor } from "./processor"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { NotFoundError } from "@/storage/storage"

import { Effect, Layer, Context, Option, Cause, Exit, Stream } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { isOverflow as overflow, usable } from "./overflow"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { buildPrompt } from "@opencode-ai/core/session/compaction"
import {
  appendMissingOutputPaths,
  formatExitCodeLine,
  savedOutputPaths,
  summarizeToolText,
  summarizeToolError,
} from "@opencode-ai/core/session/tool-result-projection"
import { SessionRestoration } from "./restoration"
import { SessionCompactionEvent } from "@opencode-ai/schema/session-compaction-event"

export const Event = SessionCompactionEvent

const [mandatoryOverflow, missingAnchor, noProgress, budgetUnshrinkable, chunkLimit] = COMPACTION_EXHAUSTED_REASONS
const [singleShotMode, tailShiftMode, progressiveMode, exhaustedMode] = COMPACTION_RECOVERY_MODES
const [selectedVerdict, belowTarget, replayOverCap, noShrink, tailDisabled, singleMessage] =
  COMPACTION_CANDIDATE_VERDICTS

export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000
const PRUNE_PROTECTED_TOOLS = ["skill"]
const MIN_PRESERVE_RECENT_TOKENS = 2_000
const MAX_PRESERVE_RECENT_TOKENS = 15_000
type Turn = {
  start: number
  end: number
}

type CompletedCompaction = {
  userIndex: number
  assistantIndex: number
  summary: string | undefined
}

export const isHiddenFailedAssistant = (message: SessionV1.WithParts) =>
  message.info.role === "assistant" &&
  !message.info.summary &&
  !!message.info.error &&
  !MessageV2.assistantVisible(message)

function serializeMessage(message: SessionV1.WithParts): { text: string; collapsedErrorName?: string } {
  if (message.info.role === "user") {
    const text = message.parts
      .filter((part): part is SessionV1.TextPart => part.type === "text" && !part.ignored)
      .map((part) => part.text)
      .filter(Boolean)
      .join("\n")
    const files = message.parts.flatMap((part) =>
      part.type === "file" ? [`[Attached ${part.mime}: ${part.filename ?? "file"}]`] : [],
    )
    return { text: [...(text ? [`[User]: ${text}`] : []), ...files].join("\n") }
  }
  const hidden = isHiddenFailedAssistant(message)
  let remaining = FAILED_ASSISTANT_TEXT_MAX_CHARS
  let clipped = false
  const lines = message.parts.flatMap((part) => {
    if (part.type === "reasoning" && hidden) return []
    if (part.type === "text") {
      if (!part.text) return []
      if (!hidden) return [`[Assistant]: ${part.text}`]
      if (!remaining) {
        clipped = true
        return []
      }
      const text = truncateUtf16Safe(part.text, remaining)
      clipped ||= text.length !== part.text.length
      remaining = clipped ? 0 : remaining - text.length
      return text ? [`[Assistant]: ${text}`] : []
    }
    if (part.type === "reasoning") return part.text ? [`[Assistant reasoning]: ${part.text}`] : []
    if (part.type !== "tool") return []
    const call = `[Assistant tool call]: ${part.tool}(${JSON.stringify(part.state.input)})${hidden ? ` [call ID: ${part.callID}]` : ""}`
    if (part.state.status === "completed") {
      const attachments = (part.state.attachments ?? []).map(
        (item) => `[Attached ${item.mime}: ${item.filename ?? "file"}]`,
      )
      const raw = [part.state.output, ...attachments].join("\n")
      const preview = part.state.time.compacted ? "[Old tool result content cleared]" : summarizeToolText(raw)
      const saved = part.state.metadata?.outputPath
      const paths = part.state.time.compacted
        ? []
        : [
            ...(typeof saved === "string" && saved ? [saved] : []),
            ...(preview !== raw ? savedOutputPaths(part.state.output) : []),
          ]
      const text = appendMissingOutputPaths(preview, paths)
      const exit = part.state.time.compacted ? undefined : formatExitCodeLine(part.state.metadata)
      return [call, `[Tool result]: ${exit ? `${text}\n${exit}` : text}`]
    }
    if (part.state.status === "error") return [call, `[Tool error]: ${summarizeToolError(part.state.error)}`]
    return [call]
  })
  if (hidden) {
    const name = message.info.error?.name ?? "UnknownError"
    if (!lines.length) return { text: "", collapsedErrorName: name }
    if (clipped) lines.push("...[truncated]")
    lines.push(
      `[Assistant attempt failed (${name})${message.parts.some((p) => p.type === "reasoning") ? "; reasoning omitted" : ""}]`,
    )
  }
  return { text: lines.join("\n") }
}

export function serializeUnits(messages: readonly SessionV1.WithParts[]) {
  const units: SerializedUnit[] = []
  const names = new Set<string>()
  let count = 0
  const flush = (index: number) => {
    if (!count) return
    units.push({
      messageID: messages[index]!.info.id,
      index,
      text: `[${count} failed assistant attempt(s) (${[...names].join(", ")}) omitted]`,
    })
    count = 0
    names.clear()
  }
  for (const [index, message] of messages.entries()) {
    const part = serializeMessage(message)
    if (part.collapsedErrorName) {
      names.add(part.collapsedErrorName)
      count++
      continue
    }
    flush(index - 1)
    if (part.text) units.push({ messageID: message.info.id, index, text: part.text })
  }
  flush(messages.length - 1)
  return units
}

function runIntermediateChunk(llm: LLM.Interface, stream: LLM.StreamInput) {
  return Effect.gen(function* () {
    const chunks: string[] = []
    let finished = false
    let usage = Session.getUsage({ model: stream.model, usage: new Usage({}) })
    const exit = yield* llm.stream(stream).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "text-delta") chunks.push(event.text)
          if (event.type === "step-finish") {
            finished = event.reason === "stop" || event.reason === "length"
            usage = Session.getUsage({
              model: stream.model,
              usage: event.usage ?? new Usage({}),
              metadata: event.providerMetadata,
            })
          }
          if (event.type === "provider-error")
            return yield* Effect.fail(
              event.classification === "context-overflow"
                ? new SessionV1.ContextOverflowError({ message: event.message }).toObject()
                : new Error(event.message),
            )
        }),
      ),
      Effect.exit,
    )
    if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
    const text = chunks.join("").trim()
    if (Exit.isSuccess(exit) && finished && text) return { status: "ok" as const, text, ...usage }
    const cause = Exit.isFailure(exit)
      ? Cause.squash(exit.cause)
      : new Error(text ? "Incomplete intermediate compaction summary" : "Empty intermediate compaction summary")
    if (isContextOverflowFailure(cause))
      return { status: "overflow" as const, error: { message: "Provider rejected the intermediate summary input" } }
    const error = SessionV1.ContextOverflowError.isInstance(cause)
      ? cause
      : MessageV2.fromError(cause, { providerID: stream.model.providerID })
    if (SessionV1.ContextOverflowError.isInstance(error)) return { status: "overflow" as const, error: error.data }
    return { status: "error" as const, error }
  })
}

function summaryText(message: SessionV1.WithParts) {
  const text = message.parts
    .filter((part): part is SessionV1.TextPart => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
  return text || undefined
}

function completedCompactions(messages: SessionV1.WithParts[]) {
  const users = new Map<MessageID, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (!msg.parts.some((part) => part.type === "compaction")) continue
    users.set(msg.info.id, i)
  }

  return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
    if (msg.info.role !== "assistant") return []
    if (!msg.info.summary || !msg.info.finish || msg.info.error) return []
    const userIndex = users.get(msg.info.parentID)
    if (userIndex === undefined) return []
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }]
  })
}

function preserveRecentBudget(input: { cfg: ConfigV1.Info; model: Provider.Model; outputTokenMax?: number }) {
  return (
    input.cfg.compaction?.preserve_recent_tokens ??
    Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable(input) * 0.25)))
  )
}

// Old pending overflow markers lack a request ID. For usage-triggered compaction,
// several users may already be waiting after the last completed working step.
function protectedStart(
  originals: SessionV1.WithParts[],
  marker: SessionV1.CompactionPart | undefined,
  auto: boolean,
  overflow?: boolean,
) {
  if (!marker) return -1
  if (marker.protected_from) return originals.findIndex((row) => row.info.id === marker.protected_from)
  if (overflow) return originals.findLastIndex((row) => row.info.role === "user")
  if (!auto) return -1
  const finished = originals.findLast((row) => row.info.role === "assistant" && row.info.finish && !row.info.error)
  return finished
    ? originals.findIndex((row) => row.info.role === "user" && MessageV2.compareChronology(row.info, finished.info) > 0)
    : -1
}

function turns(messages: SessionV1.WithParts[]) {
  const result: Turn[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (msg.parts.some((part) => part.type === "compaction")) continue
    result.push({
      start: i,
      end: messages.length,
    })
  }
  for (let i = 0; i < result.length - 1; i++) {
    result[i].end = result[i + 1].start
  }
  return result
}

function splitTurn(input: {
  messages: SessionV1.WithParts[]
  turn: Turn
  model: Provider.Model
  budget: number
  estimate: (input: { messages: SessionV1.WithParts[]; model: Provider.Model }) => Effect.Effect<number>
}) {
  return Effect.gen(function* () {
    if (input.budget <= 0) return undefined
    if (input.turn.end - input.turn.start <= 1) return undefined
    for (let start = input.turn.start + 1; start < input.turn.end; start++) {
      const size = yield* input.estimate({
        messages: input.messages.slice(start, input.turn.end),
        model: input.model,
      })
      if (size > input.budget) continue
      return start
    }
    return undefined
  })
}

export interface Interface {
  readonly isOverflow: (input: {
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
  }) => Effect.Effect<boolean>
  readonly willOverflow: (input: {
    system: string[]
    messages: ReadonlyArray<unknown>
    tools: unknown
    model: Provider.Model
  }) => Effect.Effect<boolean>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: SessionV1.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    auto: boolean
    overflow?: boolean
    protectedFrom?: MessageID
    requestUserID?: MessageID
    fixedInputTokens?: number
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const llm = yield* LLM.Service
    const config = yield* Config.Service
    const session = yield* Session.Service
    const agents = yield* Agent.Service
    const plugin = yield* Plugin.Service
    const processors = yield* SessionProcessor.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service

    const isOverflow = Effect.fn("SessionCompaction.isOverflow")(function* (input: {
      tokens: SessionV1.Assistant["tokens"]
      model: Provider.Model
    }) {
      return overflow({
        cfg: yield* config.get(),
        tokens: input.tokens,
        model: input.model,
        outputTokenMax: flags.outputTokenMax,
      })
    })

    // Estimate the canonical pre-transport payload before the request is sent.
    // Unlike isOverflow (which reads the previous finished turn's reported
    // tokens), this catches a single-step overshoot in the current payload.
    const willOverflow = Effect.fn("SessionCompaction.willOverflow")(function* (input: {
      system: string[]
      messages: ReadonlyArray<unknown>
      tools: unknown
      model: Provider.Model
    }) {
      const cfg = yield* config.get()
      if (cfg.compaction?.auto === false) return false
      if (input.model.limit.context === 0) return false
      const size = Token.estimate(
        JSON.stringify({ system: input.system, messages: input.messages, tools: input.tools }),
      )
      return size >= usable({ cfg, model: input.model, outputTokenMax: flags.outputTokenMax })
    })

    const estimate = Effect.fn("SessionCompaction.estimate")(function* (input: {
      messages: SessionV1.WithParts[]
      model: Provider.Model
    }) {
      const msgs = yield* MessageV2.toModelMessagesEffect(input.messages, input.model)
      return Token.estimate(JSON.stringify(msgs))
    })

    const select = Effect.fn("SessionCompaction.select")(function* (input: {
      messages: SessionV1.WithParts[]
      available?: number
      cfg: ConfigV1.Info
      model: Provider.Model
    }) {
      const limit = input.cfg.compaction?.tail_turns
      if (limit !== undefined && limit <= 0) return input.messages
      const budget = Math.min(
        preserveRecentBudget({ cfg: input.cfg, model: input.model, outputTokenMax: flags.outputTokenMax }),
        input.available ?? Infinity,
      )
      const measure =
        input.available === undefined
          ? estimate
          : Effect.fnUntraced(function* (args: { messages: SessionV1.WithParts[]; model: Provider.Model }) {
              return estimateMessages(yield* MessageV2.toModelMessagesEffect(args.messages, args.model))
            })
      const all = turns(input.messages)
      if (!all.length) return input.messages
      const recent = limit === undefined ? all : all.slice(-limit)

      let total = 0
      let keep: number | undefined
      for (let i = recent.length - 1; i >= 0; i--) {
        const turn = recent[i]!
        // estimate lazily so cost stays proportional to the retained tail, not the whole session
        const size = yield* measure({
          messages: input.messages.slice(turn.start, turn.end),
          model: input.model,
        })
        if (total + size <= budget) {
          total += size
          keep = turn.start
          continue
        }
        const remaining = budget - total
        const split = yield* splitTurn({
          messages: input.messages,
          turn,
          model: input.model,
          budget: remaining,
          estimate: measure,
        })
        if (split !== undefined) keep = split
        else if (!keep) {
          yield* Effect.logInfo("tail fallback", { budget, size, total })
        }
        break
      }

      if (!keep) return input.messages
      return input.messages.slice(0, keep)
    })

    // goes backwards through parts until there are PRUNE_PROTECT tokens worth of tool
    // calls, then erases output of older tool calls to free context space
    const prune = Effect.fn("SessionCompaction.prune")(function* (input: { sessionID: SessionID }) {
      const cfg = yield* config.get()
      if (!cfg.compaction?.prune) return
      yield* Effect.logInfo("pruning")

      const msgs = yield* session
        .messages({ sessionID: input.sessionID })
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)))
      if (!msgs) return

      let total = 0
      let pruned = 0
      const toPrune: SessionV1.ToolPart[] = []
      let turns = 0

      loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
        const msg = msgs[msgIndex]
        if (msg.info.role === "user") turns++
        if (turns < 2) continue
        if (msg.info.role === "assistant" && msg.info.summary && msg.info.finish && !msg.info.error) break loop
        for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
          const part = msg.parts[partIndex]
          if (part.type !== "tool") continue
          if (part.state.status !== "completed") continue
          if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue
          if (part.state.time.compacted) break loop
          const estimate = Token.estimate(part.state.output)
          total += estimate
          if (total <= PRUNE_PROTECT) continue
          pruned += estimate
          toPrune.push(part)
        }
      }

      yield* Effect.logInfo("found", { pruned, total })
      if (pruned > PRUNE_MINIMUM) {
        for (const part of toPrune) {
          if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            yield* session.updatePart(part)
          }
        }
        yield* Effect.logInfo("pruned", { count: toPrune.length })
      }
    })

    const latestUser = Effect.fnUntraced(function* (sessionID: SessionID) {
      const found = yield* session.findMessage(sessionID, (message) => message.info.role === "user").pipe(Effect.orDie)
      if (Option.isNone(found) || found.value.info.role !== "user") return undefined
      // Generated IDs agree with SQLite ordering. A custom Unicode winner can
      // disagree with JS chronology at the same timestamp (see latestRole).
      if (!/[\uD800-\uDFFF]/.test(found.value.info.id)) return found.value.info
      return MessageV2.latest(yield* session.messages({ sessionID }).pipe(Effect.orDie)).user
    })

    const processCompaction = Effect.fn("SessionCompaction.process")(function* (input: {
      parentID: MessageID
      messages: SessionV1.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }) {
      // # Step P1: resolve context and guard previously exhausted markers.
      const parent = input.messages.findLast((m) => m.info.id === input.parentID)
      if (!parent || parent.info.role !== "user") {
        throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
      }
      // The marker owns the history boundary, while the newest user owns the
      // execution configuration. They differ when a failed summary is retried.
      const userMessage = MessageV2.latest(input.messages).user ?? parent.info
      const compactionPart = parent.parts.find((part): part is SessionV1.CompactionPart => part.type === "compaction")

      // A retry can have new inputs after its marker. Those belong to the
      // next turn, not to this summary or its retained tail.
      const history = compactionPart ? input.messages.slice(0, input.messages.indexOf(parent)) : input.messages
      const originals = history.filter(MessageV2.isOriginal)
      const anchor = compactionPart?.protected_from
      const start = protectedStart(originals, compactionPart, input.auto, input.overflow)
      const mandatory = start < 0 ? [] : originals.slice(start)
      const historyForSummary = start < 0 ? originals : originals.slice(0, start)
      const currentInput = originals.findLast((m) => m.info.role === "user")?.info
      const configUser = userMessage.id === parent.info.id && currentInput?.role === "user" ? currentInput : userMessage
      const agent = yield* agents.get("compaction")
      const model = agent.model
        ? yield* provider.getModel(agent.model.providerID, agent.model.modelID).pipe(Effect.orDie)
        : yield* provider.getModel(userMessage.model.providerID, userMessage.model.modelID).pipe(Effect.orDie)
      const ordinaryModel = input.auto ? configUser.model : userMessage.model
      const primary =
        model.providerID === ordinaryModel.providerID && model.id === ordinaryModel.modelID
          ? model
          : yield* provider.getModel(ordinaryModel.providerID, ordinaryModel.modelID).pipe(Effect.orDie)
      const cfg = yield* config.get()
      const previousSummary = completedCompactions(history).at(-1)?.summary
      const budgeted = primary.limit.context > 0 && mandatory.length > 0
      // Arrivals before the marker still need replay, but attachments from users
      // outside the rejected request must reach the next model unchanged.
      const requestUser = compactionPart?.request_user_id
      const mediaEnd = requestUser ? mandatory.findIndex((row) => row.info.id === requestUser) : 0
      const stripRestoration = SessionRestoration.restorationConfig(cfg).enabled
      const rawRequired = mandatory.map((row, index) => {
        const stripped = input.overflow && index <= mediaEnd ? MessageV2.withoutUserMedia(row) : row
        return stripRestoration ? SessionRestoration.withoutRestoration(stripped) : stripped
      })
      const usablePrimary = usable({ cfg, model: primary, outputTokenMax: flags.outputTokenMax })
      const room = budgeted
        ? usablePrimary -
          ((requestUser ?? anchor) === configUser.id ? (compactionPart?.fixed_input_tokens ?? 0) : 0) -
          estimateMessages(yield* MessageV2.toModelMessagesEffect(rawRequired, primary))
        : Infinity
      // Leave room for the summary text itself so optional tail retention does
      // not pack the resumed request right up against usablePrimary.
      const summaryReserve = budgeted ? Math.min(2_048, Math.floor(usablePrimary / 8)) : 0
      const optionalBudget = Math.max(0, Math.min(room - summaryReserve, Math.floor(usablePrimary / 4)))
      const budget = usable({ cfg, model, outputTokenMax: flags.outputTokenMax })
      const cap = Math.min(
        primary.limit.context > 0 ? optionalBudget : Infinity,
        cfg.compaction?.preserve_recent_tokens ?? Infinity,
      )
      let marker = compactionPart
      const save = Effect.fnUntraced(function* (
        patch: Partial<Pick<SessionV1.CompactionPart, "checkpoint" | "exhausted">>,
      ) {
        if (!marker) return
        const updated = { ...marker, ...patch }
        yield* session.updatePart(updated)
        marker = updated
      })
      const fingerprint = () =>
        compactionFingerprint({
          markerID: input.parentID,
          summaryModel: [model.providerID, model.id],
          summaryBudget: budget,
          primaryModel: [primary.providerID, primary.id],
          usablePrimary,
          tailTurns: cfg.compaction?.tail_turns,
          preserveRecentTokens: cfg.compaction?.preserve_recent_tokens,
          reserved: cfg.compaction?.reserved,
          checkpoint: marker?.checkpoint,
        })
      const previous = marker?.exhausted
      if (previous?.fingerprint === fingerprint()) {
        yield* save({ exhausted: { ...previous, attempts: previous.attempts + 1, updated: Date.now() } })
        yield* Effect.logInfo("summary recovery", {
          mode: exhaustedMode,
          reason: previous.reason,
          attempts: previous.attempts + 1,
        })
        yield* events.publish(Session.Event.Error, {
          sessionID: input.sessionID,
          error: new SessionV1.ContextOverflowError({ message: previous.message }).toObject(),
        })
        return "stop"
      }
      if (previous) {
        // The old physical budget was measured for a different environment.
        // Reuse its cursor unless that plan already spent its entire chunk allowance.
        yield* save({
          exhausted: undefined,
          checkpoint:
            marker?.checkpoint && previous.reason !== chunkLimit
              ? { ...marker.checkpoint, effective_budget: undefined }
              : undefined,
        })
      }
      const ctx = yield* InstanceState.context
      const msg: SessionV1.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: input.parentID,
        sessionID: input.sessionID,
        mode: "compaction",
        agent: "compaction",
        variant: userMessage.model.variant,
        summary: true,
        path: {
          cwd: ctx.directory,
          root: ctx.worktree,
        },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: model.id,
        providerID: model.providerID,
        time: {
          created: Date.now(),
        },
      }
      const fail = Effect.fnUntraced(function* (error: NonNullable<SessionV1.Assistant["error"]>) {
        msg.error = error
        msg.finish = "error"
        msg.time.completed = Date.now()
        yield* session.updateMessage(msg)
        yield* events.publish(Session.Event.Error, { sessionID: input.sessionID, error })
        return false
      })
      if (room <= 0 || (anchor && start < 0)) {
        yield* exhaust(room <= 0 ? mandatoryOverflow : missingAnchor)
        return "stop"
      }
      // # Step P2: select the head or lock the retained boundary of a valid checkpoint.
      const replayCost = Effect.fnUntraced(function* (slice: SessionV1.WithParts[]) {
        return estimateMessages(yield* MessageV2.toModelMessagesEffect(slice, primary))
      })
      let head = historyForSummary
      const checkpoint = marker?.checkpoint
      const compacting = yield* plugin.trigger(
        "experimental.session.compacting",
        { sessionID: input.sessionID },
        { context: [], prompt: undefined },
      )
      const unitsFor = Effect.fnUntraced(function* (rows: SessionV1.WithParts[]) {
        const msgs = structuredClone(rows)
        yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
        return serializeUnits(msgs)
      })
      let resumed: ReturnType<typeof serializeUnits> | undefined
      let cursor = { unitIndex: 0, charOffset: 0 }
      if (checkpoint) {
        const end = historyForSummary.findIndex((m) => m.info.id === checkpoint.head_end_message_id)
        const last = historyForSummary.findIndex((m) => m.info.id === checkpoint.last_message_id)
        const tail = historyForSummary.slice(end + 1)
        if (
          end >= last &&
          last >= 0 &&
          checkpoint.chunks_completed >= 1 &&
          (checkpoint.effective_budget === undefined || checkpoint.effective_budget > 0) &&
          checkpoint.summary.trim() &&
          (!tail.length ||
            (cfg.compaction?.tail_turns !== 0 && turns(tail).length <= (cfg.compaction?.tail_turns ?? Infinity))) &&
          (yield* replayCost(tail)) <= cap
        ) {
          head = historyForSummary.slice(0, end + 1)
          const units = yield* unitsFor(head)
          const idx = units.findIndex((u) => u.messageID === checkpoint.last_message_id)
          const offset = checkpoint.last_char_offset
          if (
            idx >= 0 &&
            (offset === undefined
              ? idx + 1 < units.length
              : offset > 0 && offset < units[idx]!.text.length && !splitsPair(units[idx]!.text, offset))
          ) {
            cursor = { unitIndex: offset === undefined ? idx + 1 : idx, charOffset: offset ?? 0 }
            resumed = units
          }
        }
        if (!resumed) {
          yield* Effect.logWarning("invalid summary checkpoint", { markerID: input.parentID })
          yield* save({ checkpoint: undefined })
        }
      }
      if (!resumed)
        head = yield* select({
          messages: historyForSummary,
          cfg,
          model: input.auto ? primary : model,
          available: input.auto && primary.limit.context > 0 ? optionalBudget : undefined,
        })
      const prepareText = Effect.fnUntraced(function* (text: string) {
        const stream: LLM.StreamInput = {
          user: userMessage,
          agent,
          sessionID: input.sessionID,
          tools: {},
          system: [],
          messages: [{ role: "user", content: [{ type: "text", text }] }],
          model,
        }
        const preparedPayload = yield* llm.preparePayload(stream)
        const size = yield* Effect.promise(() => estimatePayload(preparedPayload))
        return { stream: { ...stream, preparedPayload }, size }
      })
      const prepareChunk = (prior: string | undefined, context: readonly string[]) => {
        const conversation = context.join("\n\n")
        const text = compacting.prompt
          ? [
              compacting.prompt,
              prior && `<prior-summary>\n${prior}\n</prior-summary>`,
              "The following is the conversation history:",
              conversation,
            ]
              .filter(Boolean)
              .join("\n\n")
          : [buildPrompt({ previousSummary: prior, context: [conversation] }), ...compacting.context]
              .filter(Boolean)
              .join("\n\n")
        return prepareText(text)
      }
      const prepare = Effect.fnUntraced(function* (rows: SessionV1.WithParts[]) {
        return yield* prepareChunk(
          compacting.prompt ? undefined : previousSummary,
          (yield* unitsFor(rows)).map((unit) => unit.text),
        )
      })
      const summarize = Effect.fnUntraced(function* (stream: LLM.StreamInput) {
        msg.n = mandatory.length + historyForSummary.length - head.length
        yield* session.updateMessage(msg)
        const processor = yield* processors.create({ assistantMessage: msg, sessionID: input.sessionID, model })
        const result = yield* processor.process(stream)
        return { result, error: processor.summaryOverflow }
      })
      let mode: (typeof COMPACTION_RECOVERY_MODES)[number] = singleShotMode
      let chunksCompleted = 0
      const success = yield* Effect.gen(function* () {
        let lastRejectedSize: number | undefined
        if (!resumed) {
          // # Step P3: measure the complete request after failed-turn projection and plugins.
          const original = yield* prepare(head)
          const hardLimit = model.limit.input || model.limit.context
          const preflight = hardLimit > 0 && original.size > hardLimit
          yield* Effect.logInfo("summary preflight", {
            markerID: input.parentID,
            mode: singleShotMode,
            budget,
            hardLimit,
            originalSize: original.size,
            preflight,
          })
          let refusal: { message: string; responseBody?: string } | undefined
          if (!preflight) {
            // # Step P4: one normal processor attempt settles the logical summary on success.
            const attempt = yield* summarize(original.stream)
            if (attempt.result !== "compact") return attempt.result === "continue" && !msg.error
            refusal = attempt.error
            lastRejectedSize = original.size
          }
          if (!marker) return yield* exhaust(noProgress)

          // # Step P5: try progressively shorter heads within the original replay allowance.
          const sample = (yield* session.get(input.sessionID).pipe(Effect.orDie)).metadata?.summaryBudgetSample
          const measured = history.findLast((m) => m.info.id === sample?.messageID)?.info
          const baseline =
            measured?.role === "assistant" &&
            measured.finish &&
            !measured.error &&
            measured.providerID === model.providerID &&
            measured.modelID === model.id &&
            Number.isSafeInteger(sample?.estimate) &&
            sample.estimate > 0
              ? {
                  actual: measured.tokens.input + measured.tokens.cache.read + measured.tokens.cache.write,
                  estimate: sample.estimate,
                }
              : undefined
          const exact = providerGap(refusal?.message ?? "") ?? providerGap(refusal?.responseBody ?? "")
          const floor = providerInputFloor(refusal?.message ?? "") ?? providerInputFloor(refusal?.responseBody ?? "")
          const gap = exact ?? Math.max(calibratedInput(original.size, baseline) - budget, (floor ?? 0) - budget, 0)
          yield* Effect.logInfo("summary recovery candidates", {
            mode: tailShiftMode,
            budget,
            cap,
            gap,
            gapSource: exact !== undefined ? "provider" : floor !== undefined ? "floor-and-estimate" : "estimate",
          })
          const verdict = (
            start: number,
            retained: number,
            reduction: number,
            value: (typeof COMPACTION_CANDIDATE_VERDICTS)[number],
          ) => Effect.logInfo("summary recovery candidate", { start, retained, cap, reduction, verdict: value })
          const groups = turns(historyForSummary)
          const candidates: { start: number; reduction: number; retained: number }[] = []
          let end = head.length
          let retained = yield* replayCost(historyForSummary.slice(end))
          let removedChars = 0
          if (cfg.compaction?.tail_turns === 0) yield* verdict(end, retained, 0, tailDisabled)
          if (end <= 1) yield* verdict(end, retained, 0, singleMessage)
          for (
            let i = groups.length - 1;
            cap > 0 && budget > 0 && i >= Math.max(0, groups.length - (cfg.compaction?.tail_turns ?? Infinity));
            i--
          ) {
            const start = groups[i]!.start
            if (start >= end) continue
            if (!start) break
            const group = historyForSummary.slice(start, end)
            retained += yield* replayCost(group)
            if (retained > cap) {
              yield* verdict(start, retained, 0, replayOverCap)
              break
            }
            for (const unit of serializeUnits(group)) removedChars += unit.text.length + 2
            candidates.push({ start, reduction: Math.ceil(removedChars / 3), retained })
            end = start
          }
          const plan = recoveryBoundaries(budget, gap, candidates)
          let step = plan.next()
          let sent = 0
          let best = original.size
          const tryCandidate = Effect.fnUntraced(function* (start: number, target: number, deferRejectedLog = false) {
            const candidate = historyForSummary.slice(0, start)
            const prepared = yield* prepare(candidate)
            const reduction = original.size - prepared.size
            const cost = yield* replayCost(historyForSummary.slice(start))
            const result =
              cost > cap
                ? replayOverCap
                : prepared.size >= best
                  ? noShrink
                  : reduction < target || (preflight && prepared.size > budget)
                    ? belowTarget
                    : selectedVerdict
            if (!deferRejectedLog || result === selectedVerdict) yield* verdict(start, cost, reduction, result)
            if (result !== selectedVerdict) return { reduction: undefined }
            best = prepared.size
            sent++
            head = candidate
            mode = tailShiftMode
            const attempt = yield* summarize(prepared.stream)
            if (attempt.result === "compact") lastRejectedSize = prepared.size
            return { reduction, attempt }
          })
          const shortest = candidates.at(-1)
          let inspected = 0
          while (!step.done) {
            // The stage generator skips groups whose estimated reduction is too small.
            while (inspected < candidates.length && candidates[inspected]!.start !== step.value.start) {
              const skipped = candidates[inspected++]!
              yield* verdict(skipped.start, skipped.retained, skipped.reduction, belowTarget)
            }
            inspected++
            // A rejected shortest candidate can still be tried by the below-target fallback.
            const trial = yield* tryCandidate(
              step.value.start,
              step.value.target,
              !sent && shortest?.start === step.value.start,
            )
            if (trial.attempt && trial.attempt.result !== "compact")
              return trial.attempt.result === "continue" && !msg.error
            step = plan.next(trial.reduction)
          }
          for (const candidate of candidates.slice(inspected)) {
            if (sent || candidate !== shortest)
              yield* verdict(candidate.start, candidate.retained, candidate.reduction, belowTarget)
          }
          if (!sent && shortest) {
            const trial = yield* tryCandidate(shortest.start, exact ?? 1)
            if (trial.attempt && trial.attempt.result !== "compact")
              return trial.attempt.result === "continue" && !msg.error
          }
        }

        // # Step P6: fold the locked head; retries never advance a cursor.
        mode = progressiveMode
        chunksCompleted = marker?.checkpoint?.chunks_completed ?? 0
        yield* Effect.logInfo("summary progressive recovery", {
          markerID: input.parentID,
          mode,
          chunksCompleted,
          headCount: head.length,
          retainedCount: mandatory.length + historyForSummary.length - head.length,
          mandatoryCount: mandatory.length,
        })
        const units = resumed ?? (yield* unitsFor(head))
        let prior = marker?.checkpoint?.summary ?? previousSummary
        let effectiveBudget = Math.min(
          budget > 0 ? Math.floor(budget * PROGRESSIVE_CHUNK_SAFETY_RATIO) : UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS,
          marker?.checkpoint?.effective_budget ?? Infinity,
          lastRejectedSize === undefined
            ? Infinity
            : Math.max(MIN_CHUNK_BUDGET_TOKENS, Math.floor(lastRejectedSize * CHUNK_SHRINK_FACTOR)),
        )
        let shrinks = 0
        let condensed = false
        while (cursor.unitIndex < units.length && chunksCompleted < MAX_TOTAL_CHUNKS_PER_MARKER) {
          const planned = yield* planProgressiveChunk({
            units,
            cursor,
            rollingSummary: prior,
            effectiveBudget,
            prepareChunk,
          })
          if (planned.status === "budget-unshrinkable") {
            if (prior && !condensed) {
              condensed = true
              const compact = yield* prepareText(
                "Condense this prior summary, preserving decisions and unfinished work:\n\n" + prior,
              )
              if (compact.size <= effectiveBudget) {
                const reduced = yield* runIntermediateChunk(llm, compact.stream)
                if (reduced.status === "error") return yield* fail(reduced.error)
                if (reduced.status === "ok" && (yield* prepareChunk(reduced.text, [])).size < planned.overheadSize) {
                  prior = reduced.text
                  if (marker?.checkpoint)
                    yield* save({ checkpoint: { ...marker.checkpoint, summary: prior, updated: Date.now() } })
                  continue
                }
              }
            }
            return yield* exhaust(budgetUnshrinkable)
          }
          yield* Effect.logInfo("summary progressive chunk", {
            markerID: input.parentID,
            mode: progressiveMode,
            unitIndex: cursor.unitIndex,
            charOffset: cursor.charOffset,
            size: planned.size,
            effectiveBudget,
            completed: chunksCompleted,
            shrinks,
            isFinal: planned.isFinal,
          })
          if (!planned.isFinal) {
            // # Step P7a: intermediate streams settle only a checkpoint.
            const chunk = yield* runIntermediateChunk(llm, planned.stream)
            if (chunk.status === "error") return yield* fail(chunk.error)
            if (chunk.status === "ok") {
              prior = chunk.text
              chunksCompleted++
              cursor = planned.nextCursor
              yield* save({
                checkpoint: {
                  head_end_message_id: head[head.length - 1]!.info.id,
                  last_message_id: planned.lastMessageID,
                  last_char_offset: cursor.charOffset || undefined,
                  summary: prior,
                  chunks_completed: chunksCompleted,
                  effective_budget: effectiveBudget,
                  updated: Date.now(),
                },
              })
              shrinks = 0
              condensed = false
              continue
            }
          }
          if (planned.isFinal) {
            // # Step P7b: only the terminal physical request commits the retained count.
            const attempt = yield* summarize(planned.stream)
            if (attempt.result !== "compact") return attempt.result === "continue" && !msg.error
          }
          const next = shrinkChunkBudget(Math.min(effectiveBudget, planned.size), shrinks)
          if (next === undefined) return yield* exhaust(noProgress)
          effectiveBudget = next
          shrinks++
          condensed = false
        }
        return yield* exhaust(chunksCompleted >= MAX_TOTAL_CHUNKS_PER_MARKER ? chunkLimit : noProgress)
      }).pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit) || msg.error || msg.finish) return Effect.void
          // Preparing a shorter candidate is interruptible too, between calls to
          // SessionProcessor. Settle the one pending row on cancellation/defect.
          const interrupted = Cause.hasInterruptsOnly(exit.cause)
          msg.error = MessageV2.fromError(
            interrupted ? new DOMException("Compaction interrupted", "AbortError") : Cause.squash(exit.cause),
            { providerID: model.providerID, aborted: interrupted },
          )
          msg.finish = "error"
          msg.time.completed = Date.now()
          return session
            .updateMessage(msg)
            .pipe(
              Effect.andThen(events.publish(Session.Event.Error, { sessionID: input.sessionID, error: msg.error })),
              Effect.asVoid,
            )
        }),
      )
      if (!success) return "stop"
      // # Step P8: the terminal summary is already durable before clearing recovery state.
      if (marker?.checkpoint || marker?.exhausted) yield* save({ checkpoint: undefined, exhausted: undefined })

      yield* Effect.logInfo("summary recovery complete", {
        markerID: input.parentID,
        mode,
        chunksCompleted: chunksCompleted + 1,
        retainedCount: msg.n,
        headCount: head.length,
        mandatoryCount: mandatory.length,
      })
      if (input.auto) {
        const continuationUser = Effect.fnUntraced(function* () {
          const newest = yield* latestUser(input.sessionID)
          return newest && newest.id !== parent.info.id ? newest : configUser
        })
        const current = yield* continuationUser()
        const info = yield* provider.getProvider(current.model.providerID)
        if (
          (yield* plugin.trigger(
            "experimental.compaction.autocontinue",
            {
              sessionID: input.sessionID,
              agent: current.agent,
              model: yield* provider.getModel(current.model.providerID, current.model.modelID).pipe(Effect.orDie),
              provider: {
                source: info.source,
                info,
                options: info.options,
              },
              message: current,
              overflow: input.overflow === true,
            },
            { enabled: true },
          )).enabled
        ) {
          // The plugin may await external work while another user arrives.
          const next = yield* continuationUser()
          const continueMsg = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: input.sessionID,
            time: { created: Date.now() },
            agent: next.agent,
            model: next.model,
            format:
              next.format?.type === "json_schema"
                ? new SessionV1.OutputFormatJsonSchema(next.format)
                : next.format?.type === "text"
                  ? new SessionV1.OutputFormatText(next.format)
                  : undefined,
            tools: next.tools,
            system: next.system,
          })
          const text =
            (input.overflow
              ? "The previous request exceeded the provider's size limit. Continue from the retained user input and tool results.\n\n"
              : "") +
            "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: continueMsg.id,
            sessionID: input.sessionID,
            type: "text",
            // Internal marker for auto-compaction followups so provider plugins
            // can distinguish them from manual post-compaction user prompts.
            // This is not a stable plugin contract and may change or disappear.
            metadata: { compaction_continue: true, ...(mandatory[0] ? { protected_from: mandatory[0].info.id } : {}) },
            synthetic: true,
            text,
            time: {
              start: Date.now(),
              end: Date.now(),
            },
          })
        }
      }

      yield* events.publish(Event.Compacted, { sessionID: input.sessionID })
      return "continue"

      function exhaust(reason: (typeof COMPACTION_EXHAUSTED_REASONS)[number]) {
        return Effect.gen(function* () {
          // # Step P9: persist deterministic exhaustion; future retries consult it before calling the provider.
          const message = `Session too large to compact (${reason}). Use a model with a larger input window or adjust the compaction settings.`
          yield* save({ exhausted: { reason, attempts: 1, fingerprint: fingerprint(), updated: Date.now(), message } })
          yield* Effect.logWarning("summary recovery exhausted", {
            markerID: input.parentID,
            mode: exhaustedMode,
            reason,
            budget,
          })
          return yield* fail(new SessionV1.ContextOverflowError({ message }).toObject())
        })
      }
    })

    const create = Effect.fn("SessionCompaction.create")(function* (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      auto: boolean
      protectedFrom?: MessageID
      requestUserID?: MessageID
      fixedInputTokens?: number
      overflow?: boolean
    }) {
      const msg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: { created: Date.now() },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        overflow: input.overflow,
        protected_from: input.protectedFrom,
        request_user_id: input.requestUserID,
        fixed_input_tokens: input.fixedInputTokens,
      })
    })

    return Service.of({
      isOverflow,
      willOverflow,
      prune,
      process: processCompaction,
      create,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Config.node,
    LLM.node,
    Session.node,
    Agent.node,
    Plugin.node,
    SessionProcessor.node,
    Provider.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
  ],
})

export * as SessionCompaction from "./compaction"
