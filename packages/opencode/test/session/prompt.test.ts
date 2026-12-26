import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { eq } from "drizzle-orm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { expect, setSystemTime } from "bun:test"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect"
import { FastCheck } from "effect/testing"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { NamedError } from "@opencode-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import type { Hooks } from "@opencode-ai/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"

import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { SessionMessageTable } from "@opencode-ai/core/session/sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { AGENT_ROSTER_SENTINEL } from "../../src/session/reminders"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "@opencode-ai/core/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Format } from "../../src/format"
import { provideInstance, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { httpError, raw, reply, TestLLMServer, type Item, type Usage } from "../lib/llm-server"
import { periodicToolCallResponse, type PeriodicToolCallChunkStyle } from "../lib/periodic-tool-calls"
import { oracle } from "../lib/doom-loop-oracle"
import { StepTail } from "../../src/session/step-tail"
import { markPluginDependenciesReady } from "../fixture/plugin"
import { ShellOutputTool } from "@/tool/shell"
import type { Tool } from "../../src/tool/tool"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { Identifier } from "../../src/id/id"
import { AgentManagement } from "@/agent-management/schema"
import { AgentRun } from "@/agent-management/run"
import { AGENT_SEND_TOOL_ID } from "@/tool/agent"
import { AgentEvent } from "@opencode-ai/schema/agent-event"
import { Npm } from "@opencode-ai/core/npm"
import { NpmTest } from "../fake/npm"

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: SessionV1.Part[]) {
  return parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
}

type CompletedToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }
type ErrorToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateError }

function completedTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

function makeMcp(instructions: MCP.ServerInstructions[] = [], tools: Record<string, MCP.McpTool> = {}) {
  return Layer.succeed(
    MCP.Service,
    MCP.Service.of({
      status: () => Effect.succeed({}),
      clients: () => Effect.succeed({}),
      instructions: () => Effect.succeed(instructions),
      tools: () => Effect.succeed(tools),
      prompts: () => Effect.succeed({}),
      resources: () => Effect.succeed({}),
      resourceTemplates: () => Effect.succeed({}),
      add: () => Effect.succeed({ status: { status: "disabled" as const } }),
      connect: () => Effect.void,
      disconnect: () => Effect.void,
      getPrompt: () => Effect.succeed(undefined),
      readResource: () => Effect.succeed(undefined),
      startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      removeAuth: () => Effect.void,
      supportsOAuth: () => Effect.succeed(false),
      hasStoredTokens: () => Effect.succeed(false),
      getAuthStatus: () => Effect.succeed("not_authenticated" as const),
    }),
  )
}

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const processorCreateStarted: Array<() => void> = []
const blockingProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: () => Effect.sync(() => processorCreateStarted.shift()?.()).pipe(Effect.andThen(Effect.never)),
  }),
)

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })

const oversizedToolID = "oversized_test_tool"
const oversizedToolPlugin = Layer.succeed(
  Plugin.Service,
  Plugin.Service.of({
    init: () => Effect.void,
    trigger: ((_name: unknown, _input: unknown, output: unknown) =>
      Effect.succeed(output)) as Plugin.Interface["trigger"],
    list: () =>
      Effect.succeed([
        {
          tool: {
            [oversizedToolID]: {
              description: "x".repeat(400_000),
              args: {},
              execute: async () => "ok",
            },
          },
        },
      ]),
  }),
)

// Issue #81 (subplan agentmgmt-2-run-state §5.1): a plugin whose stop decisions
// are scripted per test. Module-level on purpose: the layer is built once per
// `it` instance, so each test resets the script before it runs.
type StopHookInput = Parameters<NonNullable<Hooks["experimental.session.stop"]>>[0]
type StopHookOutput = Parameters<NonNullable<Hooks["experimental.session.stop"]>>[1]
type StopHookHandler = (input: StopHookInput, output: StopHookOutput) => void | Promise<void>
const stopHook = {
  handlers: [] as StopHookHandler[],
  calls: [] as StopHookInput[],
  // The LLM queue and this plugin are shared by every test in the group, and a
  // parent's forked run on a notice outlives the test that started it. Scoping
  // the script to one session keeps that run from reading the next test's
  // decisions.
  only: undefined as SessionID | undefined,
  reset(handlers: StopHookHandler[], only?: SessionID) {
    stopHook.handlers = handlers
    stopHook.calls = []
    stopHook.only = only
  },
}
// Blocks with each reason in turn, then allows. An empty string is a block
// with nothing to say, which the loop treats as allow.
function blocks(reasons: string[]): StopHookHandler {
  let index = 0
  return (_input, output) => {
    const reason = reasons[index++]
    if (reason === undefined) return
    output.decision = "block"
    output.reason = reason
  }
}
const stopHookPlugin = Layer.succeed(
  Plugin.Service,
  Plugin.Service.of({
    init: () => Effect.void,
    list: () => Effect.succeed([]),
    trigger: ((name: string, input: unknown, output: unknown) =>
      name === "experimental.session.stop" &&
      (stopHook.only === undefined || (input as StopHookInput).sessionID === stopHook.only)
        ? Effect.promise(async () => {
            stopHook.calls.push(input as StopHookInput)
            for (const handler of stopHook.handlers) await handler(input as StopHookInput, output as StopHookOutput)
            return output
          })
        : Effect.succeed(output)) as Plugin.Interface["trigger"],
  }),
)

const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })

const promptRoot = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
])

function makePrompt(input?: {
  mcpInstructions?: MCP.ServerInstructions[]
  mcpTools?: Record<string, MCP.McpTool>
  processor?: "blocking"
}) {
  const replacements = [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions, input?.mcpTools)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return LayerNode.compile(promptRoot, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return LayerNode.compile(promptRoot, replacements)
}

// T3 injects one failed run-record write per marked session: this Session
// wraps the real one and dies on the first updateMetadata that closes a run
// record of a session in `pending`, or opens one of a session in
// `pendingStart` — thrown inside the update, which runs under the lock, so
// the failure is a defect of the write itself. Everything else goes straight
// through.
const metadataFailure = { pending: new Set<string>(), pendingStart: new Set<string>() }
const failingMetadataSession = LayerNode.make({
  service: Session.Service,
  layer: Layer.effect(
    Session.Service,
    Effect.gen(function* () {
      const real = yield* Session.Service
      return Session.Service.of({
        ...real,
        updateMetadata: (input) =>
          real.updateMetadata({
            sessionID: input.sessionID,
            update: (current) => {
              const next = input.update(current)
              const run = next === undefined ? undefined : AgentRun.read(next)
              if (run?.ended_at !== undefined && metadataFailure.pending.delete(input.sessionID)) {
                throw new Error("injected end write failure")
              }
              if (run && run.ended_at === undefined && metadataFailure.pendingStart.delete(input.sessionID)) {
                throw new Error("injected start write failure")
              }
              return next
            },
          }),
      })
    }),
  ).pipe(
    Layer.provide(
      Session.node.implementation! as Layer.Layer<
        Session.Service,
        never,
        BackgroundJob.Service | RuntimeFlags.Service | Database.Service | EventV2Bridge.Service
      >,
    ),
  ),
  deps: [BackgroundJob.node, RuntimeFlags.node, Database.node, EventV2Bridge.node],
})

function makeHttp(input?: {
  mcpInstructions?: MCP.ServerInstructions[]
  mcpTools?: Record<string, MCP.McpTool>
  processor?: "blocking"
  plugin?: "oversized-tool" | "stop-hook" | "file-loaded"
  session?: "failing-metadata"
}) {
  const root = LayerNode.group([promptRoot, testLLMServerNode])
  const replacements = [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions, input?.mcpTools)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return LayerNode.compile(root, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  if (input?.plugin === "oversized-tool") {
    return LayerNode.compile(root, [...replacements, [Plugin.node, oversizedToolPlugin]])
  }
  if (input?.plugin === "stop-hook") {
    return LayerNode.compile(root, [...replacements, [Plugin.node, stopHookPlugin]])
  }
  if (input?.plugin === "file-loaded") {
    // The plugin is a local file without dependencies; keep loading and hooks real.
    return LayerNode.compile(root, [...replacements, [Npm.node, NpmTest.noop]])
  }
  if (input?.session === "failing-metadata") {
    return LayerNode.compile(root, [...replacements, [Session.node, failingMetadataSession]])
  }
  return LayerNode.compile(root, replacements)
}

function makeHttpNoLLMServer(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  return makePrompt(input)
}

const it = testEffect(makeHttp())
const withOversizedTool = testEffect(makeHttp({ plugin: "oversized-tool" }))
const withStopHook = testEffect(makeHttp({ plugin: "stop-hook" }))
const withFilePlugin = testEffect(makeHttp({ plugin: "file-loaded" }))
const withFailingMetadata = testEffect(makeHttp({ session: "failing-metadata" }))
const noLLMServer = testEffect(makeHttpNoLLMServer())
const raceNoLLMServer = testEffect(makeHttpNoLLMServer({ processor: "blocking" }))
const withMcpInstructions = testEffect(
  makeHttp({
    mcpInstructions: [
      {
        name: "guide-server",
        instructions: "Use lookup before mutate.",
        tools: ["guide-server_lookup"],
      },
    ],
  }),
)
// An MCP server exposing one tool whose result carries structuredContent — the
// wire path under projection (session/tools.ts projectMcpToolResult).
const withMcpTool = testEffect(
  makeHttp({
    mcpTools: {
      "guide-server": {
        def: {
          name: "lookup",
          description: "lookup things",
          inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        },
        client: {
          callTool: async (request: { arguments?: { q?: string } }) => {
            if (request.arguments?.q === "large diagnostics")
              return {
                content: [{ type: "text", text: "lookup failed for test query" }],
                structuredContent: { detail: "界".repeat(65_536) },
                isError: true,
              }
            return {
              content: [{ type: "text", text: "查询完成" }],
              structuredContent: { matches: [{ path: "src/a.ts", line: 42 }] },
              isError: false,
            }
          },
        } as unknown as Client,
      },
    },
  }),
)
const unix = process.platform !== "win32" ? it.instance : it.instance.skip
const unixNoLLMServer = process.platform !== "win32" ? noLLMServer.instance : noLLMServer.instance.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

function crossoverCfg(url: string) {
  return providerCfg(url)
}

function preflightCfg(url: string) {
  const config = providerCfg(url)
  return {
    ...config,
    compaction: {
      reserved: 30_000,
      tail_turns: 0,
    },
    provider: {
      ...config.provider,
      test: {
        ...config.provider.test,
        models: {
          ...config.provider.test.models,
          "test-model": {
            ...config.provider.test.models["test-model"],
            limit: {
              ...config.provider.test.models["test-model"].limit,
              input: 100_000,
            },
          },
        },
      },
    },
  }
}

const crossoverUsage = { input: 95_000, output: 1 } satisfies Usage

function usageWithoutFinish(usage: Usage) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ delta: {} }],
    usage: {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      total_tokens: usage.input + usage.output,
    },
  }
}

function partialWithoutFinish(input: { text?: string; reason?: string; usage: Usage }) {
  const chunk = (delta: Record<string, unknown>) => ({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ delta }],
  })
  return raw({
    chunks: [
      chunk({ role: "assistant" }),
      ...(input.reason ? [chunk({ reasoning_content: input.reason })] : []),
      ...(input.text ? [chunk({ content: input.text })] : []),
      usageWithoutFinish(input.usage),
    ],
  })
}

function vendorFinish(text: string, reason: string) {
  const chunk = (delta: Record<string, unknown>, finish?: string) => ({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }],
  })
  return raw({
    chunks: [chunk({ role: "assistant" }), chunk({ content: text }), chunk({}, reason)],
  })
}

function toolWithoutFinish(name: string, input: unknown, usage?: Usage) {
  const chunk = (delta: Record<string, unknown>) => ({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ delta }],
  })
  return raw({
    chunks: [
      chunk({ role: "assistant" }),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_incomplete",
            type: "function",
            function: { name, arguments: "" },
          },
        ],
      }),
      chunk({
        tool_calls: [
          {
            index: 0,
            function: { arguments: JSON.stringify(input) },
          },
        ],
      }),
      ...(usage ? [usageWithoutFinish(usage)] : []),
    ],
  })
}

const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, text)
})

const writeConfig = Effect.fn("test.writeConfig")(function* (dir: string, config: Partial<ConfigV1.Info>) {
  yield* writeText(
    path.join(dir, "opencode.json"),
    JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config }),
  )
})

const useServerConfig = Effect.fn("test.useServerConfig")(function* (config: (url: string) => Partial<ConfigV1.Info>) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeConfig(dir, config(llm.url))
  return { dir, llm }
})

// Wait for a session's runner to enter a busy state. SessionStatus is flipped
// inside Runner.startShell's serialized transition, so cancel can't no-op once
// we observe it.
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "2 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )

const hasBash = Effect.sync(() => Bun.which("bash") !== null)

const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>): PromiseLike<A> => ({
  then: (onfulfilled, onrejected) => {
    Effect.runFork(
      Deferred.await(deferred).pipe(
        Effect.match({
          onFailure: (error) => {
            onrejected?.(error)
          },
          onSuccess: (value) => {
            onfulfilled?.(value)
          },
        }),
      ),
    )
    return deferredAsPromise(deferred) as PromiseLike<never>
  },
})

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const succeedVoid = (deferred: Deferred.Deferred<void>) => {
  Effect.runSync(Deferred.succeed(deferred, void 0).pipe(Effect.ignore))
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string, metadata?: Record<string, unknown>) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
    ...(metadata ? { metadata } : {}),
  })
  return msg
})

const seed = Effect.fn("test.seed")(function* (
  sessionID: SessionID,
  opts?: { finish?: string; userText?: string; assistantText?: string },
) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, opts?.userText ?? "hello")
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: opts?.assistantText ?? "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref, command?: string) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent: "general",
      model,
      ...(command ? { command } : {}),
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

// Loop semantics

noLLMServer.instance(
  "loop exits immediately when last assistant has stop finish",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
    }),
  { config: cfg },
)

noLLMServer.instance(
  "loop exits without a provider request for a historical rollover transcript with a stale parent",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const before = 2 ** 36 - 2
      const after = 2 ** 36 + 1
      const preWrapUserID = MessageID.make(Identifier.create("msg", "ascending", before))
      const preWrapAssistantID = MessageID.make(Identifier.create("msg", "ascending", before + 1))
      const postWrapUserID = MessageID.make(Identifier.create("msg", "ascending", after))
      const terminalAssistantID = MessageID.make(Identifier.create("msg", "ascending", after + 1))
      yield* sessions.updateMessage({
        id: preWrapUserID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: before },
      })
      yield* sessions.updateMessage({
        id: preWrapAssistantID,
        role: "assistant",
        parentID: preWrapUserID,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: before + 1 },
        finish: "tool-calls",
      })
      yield* sessions.updateMessage({
        id: postWrapUserID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: after },
      })
      yield* sessions.updateMessage({
        id: terminalAssistantID,
        role: "assistant",
        // Historical assistants created during the rollover inherited the
        // pre-wrap user selected by the old raw-ID latest() implementation.
        parentID: preWrapUserID,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: after + 1 },
        finish: "stop",
      })

      const result = yield* prompt.loop({ sessionID: chat.id })

      expect(preWrapUserID > terminalAssistantID).toBe(true)
      expect(preWrapAssistantID > terminalAssistantID).toBe(true)
      expect(postWrapUserID).not.toBe(preWrapUserID)
      expect(result.info.id).toBe(terminalAssistantID)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "loop exits for a completed parent turn with nonmonotonic message IDs",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const userID = MessageID.make("msg_z_user")
      const assistantID = MessageID.make("msg_a_assistant")
      yield* sessions.updateMessage({
        id: userID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: 100 },
      })
      yield* sessions.updateMessage({
        id: assistantID,
        role: "assistant",
        parentID: userID,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: 200, completed: 201 },
        finish: "stop",
      })

      const result = yield* prompt.loop({ sessionID: chat.id })

      expect(result.info.id).toBe(assistantID)
    }),
  { config: cfg },
)

it.instance("loop exits without an LLM request for interrupted orphan tool calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "interrupted-call",
      tool: "edit",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 1, end: 2 },
      },
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("loop does not replay a persisted assistant error with a completed tool", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id)
    seeded.assistant.error = new NamedError.Unknown({ message: "persisted provider failure" }).toObject()
    yield* sessions.updateMessage(seeded.assistant)
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "completed-call",
      tool: "read",
      state: {
        status: "completed",
        input: { filePath: "README.md" },
        output: "done",
        title: "README.md",
        metadata: {},
        time: { start: 1, end: 2 },
      },
    })
    yield* llm.text("must not replay")

    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(result.info.id).toBe(seeded.assistant.id)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error).toEqual(seeded.assistant.error)
    }
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("loop allows a new user message after a persisted assistant error", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id)
    seeded.assistant.error = new NamedError.Unknown({ message: "persisted provider failure" }).toObject()
    yield* sessions.updateMessage(seeded.assistant)
    yield* user(chat.id, "try again")
    yield* llm.text("recovered")

    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(result.info.id).not.toBe(seeded.assistant.id)
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "recovered" }))
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

it.instance("loop calls LLM and returns assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    const parts = result.parts.filter((p) => p.type === "text")
    expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

it.instance("a successful provider request pairs its input usage with a durable local estimate", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Budget sample", permission: allowAll })
    yield* user(chat.id, "estimate this request")
    yield* llm.push(reply().text("done").usage({ input: 91, output: 13 }).stop())
    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role === "assistant" && result.info.tokens.input).toBe(91)
    expect((yield* sessions.get(chat.id)).metadata?.summaryBudgetSample).toEqual({
      messageID: result.info.id,
      estimate: expect.any(Number),
    })
    expect((yield* sessions.get(chat.id)).metadata?.summaryBudgetSample.estimate).toBeGreaterThan(0)
  }),
)

it.instance("loop delivers the shared working agreement on the wire", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Shared agreement e2e",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("ok")
    yield* prompt.loop({ sessionID: chat.id })

    const body = (yield* llm.inputs).at(-1)!
    const wire = JSON.stringify(body)
    // the shared agreement rides the system prompt…
    expect(wire).toContain("# Working agreement")
    expect(wire).toContain("carry it to completion")
    // …and the dropped hard rules are gone from the wire too
    expect(wire).not.toContain("fewer than 4 lines")
    expect(wire).not.toContain("DO NOT ADD ***ANY***")
    // #59: tool descriptions state mechanics, they do not prescribe workflow —
    // the delegation prescription this PR once added is gone from the wire.
    expect(wire).not.toContain("When to delegate")
  }),
)

it.instance("explicit agent prompt opts out of the shared section on the wire", () =>
  Effect.gen(function* () {
    const marker = "CUSTOM_MARKER_PROMPT_AGENT_BUILD"
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: { build: { prompt: marker } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Opt-out e2e",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("ok")
    yield* prompt.loop({ sessionID: chat.id })

    const body = (yield* llm.inputs).at(-1)!
    const wire = JSON.stringify(body)
    expect(wire).toContain(marker)
    expect(wire).not.toContain("# Working agreement")
    // the model template is replaced wholesale by the explicit prompt
    expect(wire).not.toContain("interactive CLI tool that helps users with software engineering tasks")
  }),
)

it.instance("loop replays a non-zero bash exit code into the next model request", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Exit code e2e",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "run it" }],
    })
    yield* llm.tool("bash", { command: `bun -e "process.exit(7)"` })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: chat.id })

    const bodies = yield* llm.inputs
    const replay = bodies.filter((body) => JSON.stringify(body).includes('"role":"tool"')).at(-1)
    expect(replay).toBeDefined()
    const toolMessage = (replay!.messages as { role: string; content: unknown }[]).find((m) => m.role === "tool")
    expect(JSON.stringify(toolMessage)).toContain("(no output)")
    expect(JSON.stringify(toolMessage)).toContain("[exit code: 7]")
  }),
)

it.instance("loop replays grep output_mode results into the next model request", () =>
  Effect.gen(function* () {
    const test = yield* TestInstance
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Grep e2e",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* Effect.promise(() => Bun.write(path.join(test.directory, "needle-a.txt"), "needle\n"))
    yield* Effect.promise(() => Bun.write(path.join(test.directory, "needle-b.txt"), "needle\n"))
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find needles" }],
    })
    yield* llm.tool("grep", { pattern: "needle", output_mode: "files_with_matches" })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: chat.id })

    const bodies = yield* llm.inputs
    const replay = bodies.filter((body) => JSON.stringify(body).includes('"role":"tool"')).at(-1)
    expect(replay).toBeDefined()
    const wire = JSON.stringify(replay)
    expect(wire).toContain("Found 2 files")
    expect(wire).toContain("needle-a.txt")
    expect(wire).toContain("needle-b.txt")
  }),
)

withMcpTool.instance("a long structured MCP error is bounded on the next model request", () =>
  Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const dir = (yield* TestInstance).directory
    yield* writeConfig(dir, providerCfg(llm.url))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ permission: [{ permission: "*", pattern: "*", action: "allow" }] })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "look it up" }],
    })
    yield* llm.tool("guide-server", { q: "large diagnostics" })
    yield* llm.text("done")
    yield* prompt.loop({ sessionID: chat.id })

    const replay = (yield* llm.inputs).at(-1)!
    const message = (replay.messages as { role: string; content: unknown }[]).find((m) => m.role === "tool")
    expect(message).toBeDefined()
    const wire = JSON.stringify(message)
    expect(wire).toContain("lookup failed for test query")
    expect(wire).not.toContain("tool call succeeded")
    expect(Buffer.byteLength(wire)).toBeLessThan(Truncate.MAX_BYTES + 2_048)
  }),
)

// The MCP projection runs on the real tool-call path (session/tools.ts): the
// model's request must carry the appended structuredContent, not just the text
// item — this is what the unit tests on projectMcpToolResult cannot prove.
withMcpTool.instance("loop replays an MCP structuredContent into the next model request", () =>
  Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const dir = (yield* TestInstance).directory
    yield* writeConfig(dir, providerCfg(llm.url))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "MCP projection e2e",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "look it up" }],
    })
    yield* llm.tool("guide-server", { q: "needle" })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: chat.id })

    const bodies = yield* llm.inputs
    const replay = bodies.filter((body) => JSON.stringify(body).includes('"role":"tool"')).at(-1)
    expect(replay).toBeDefined()
    const wire = JSON.stringify(replay)
    // Both the text item and the appended structuredContent ride the replay;
    // "src/a.ts" appears once inside the structured JSON payload.
    expect(wire).toContain("src/a.ts")
    expect(wire).toContain("查询完成")
    expect(wire.split("src/a.ts")).toHaveLength(2)
  }),
)

for (const variant of ["turbo", "default"]) {
  it.instance(`shell completion preserves the current ${variant} variant on the wire`, () =>
    Effect.gen(function* () {
      const { llm, dir } = yield* useServerConfig((url) => {
        const cfg = providerCfg(url)
        const test = cfg.provider.test
        return {
          ...cfg,
          agent: { plan: { model: "test/test-model", variant: "high" } },
          provider: {
            ...cfg.provider,
            test: {
              ...test,
              models: { "test-model": { ...test.models["test-model"], variants: { high: {}, turbo: {} } } },
            },
          },
        }
      })
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Background shell e2e",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "start the server" }],
      })
      yield* llm.tool("bash", {
        command: `bun -e "const end = Date.now() + 15000; while (!(await Bun.file('finish-shell').exists()) && Date.now() < end) await Bun.sleep(20); console.log('bg-done-marker')"`,
        run_in_background: true,
      })
      yield* llm.text("started")
      yield* llm.text("ack")

      yield* prompt.loop({ sessionID: chat.id })

      // The shell waits on the file, so the user can switch after its tool
      // call has returned and before the completion notice is delivered.
      yield* sessions.setAgentModel({
        sessionID: chat.id,
        agent: "plan",
        model: { providerID: ref.providerID, id: ref.modelID, variant },
        time: Date.now(),
      })
      yield* writeText(path.join(dir, "finish-shell"), "ready")

      // The background process exits, the completion notification is delivered
      // through the real deliverAsync path, and that message wakes a new model
      // request — the notification must be on that wire.
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const hits = yield* llm.hits
          return hits.length >= 3 ? true : undefined
        }),
        "background completion never reached the model",
      )
      const bodies = yield* llm.inputs
      const notification = bodies.filter((body) => JSON.stringify(body).includes("[shell task finished]")).at(-1)
      expect(notification).toBeDefined()
      const wire = JSON.stringify(notification)
      expect(wire).toContain("bg-done-marker")
      expect(wire).toContain("exit 0")
      const session = yield* sessions.get(chat.id)
      expect(session.agent).toBe("plan")
      expect(session.model?.variant).toBe(variant)
      const notice = (yield* sessions.messages({ sessionID: chat.id })).find((row) =>
        row.parts.some((part) => part.type === "text" && part.text.startsWith("[shell task finished]")),
      )
      expect(notice?.info.role).toBe("user")
      if (notice?.info.role === "user") {
        expect(notice.info.model.variant).toBe(variant === "default" ? undefined : variant)
      }
    }),
  )
}

it.instance("loop stays silent for a zero bash exit code", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Exit zero e2e",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "run it" }],
    })
    yield* llm.tool("bash", { command: `bun -e "process.exit(0)"` })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: chat.id })

    const bodies = yield* llm.inputs
    const replay = bodies.filter((body) => JSON.stringify(body).includes('"role":"tool"')).at(-1)
    expect(replay).toBeDefined()
    expect(JSON.stringify(replay)).not.toContain("[exit code:")
  }),
)

withMcpInstructions.instance(
  "loop includes MCP instructions in model system context",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "timed out waiting for MCP instruction request", "10 seconds")

      const hits = yield* llm.hits
      const body = JSON.stringify(hits[0]?.body)
      expect(body).toContain('<server name=\\"guide-server\\">')
      expect(body).toContain("Use lookup before mutate.")
      yield* Fiber.interrupt(fiber)
    }),
  15_000,
)

it.instance("legacy prompt emits message events without session.next events", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      agent: "plan",
      model: { providerID: ProviderV2.ID.make("old"), id: ModelV2.ID.make("old-model") },
    })
    const seen: string[] = []
    const off = yield* events.listen((event) => {
      seen.push(event.type)
      return Effect.void
    })

    const first = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    const second = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "again" }],
    })
    yield* off

    expect(first.info.role).toBe("user")
    expect(second.info.role).toBe("user")
    if (first.info.role === "user" && second.info.role === "user") {
      expect(first.info.model).toEqual(ref)
      expect(second.info.model).toEqual(ref)
    }
    expect(yield* sessions.get(chat.id)).toMatchObject({
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID },
    })
    expect(seen).toContain(Session.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.PartUpdated.type)
    expect(seen.filter((type) => type.startsWith("session.next."))).toEqual([])
  }),
)

it.instance("loop surfaces content-filter finishes as session errors", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const expected = {
      name: "ContentFilterError",
      data: { message: "The response was blocked by the provider's content filter" },
    } satisfies NonNullable<SessionV1.Assistant["error"]>
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().text("partial response").contentFilter())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("content-filter")
      expect(result.info.error).toEqual(expected)
      expect(stored.info.error).toEqual(result.info.error)
      expect(errors).toContainEqual(expected)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "partial response" })]),
    )
  }),
)

it.instance("loop persists length without visible output and publishes one error", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "truncate" }],
    })
    yield* llm.push(reply().usage({ input: 10, output: 10 }).length())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("length")
      expect(result.info.error?.name).toBe("MessageOutputLengthError")
      expect(stored.info.finish).toBe("length")
      expect(stored.info.error).toEqual(result.info.error)
    }
    expect(result.parts.some((part) => part.type === "text")).toBe(false)
    expect(errors.map((error) => error.name)).toEqual(["MessageOutputLengthError"])
  }),
)

it.instance("loop preserves partial text and reasoning on length without replay", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "truncate with partial" }],
    })
    yield* llm.push(
      reply().reason("unfinished reasoning").text("partial answer").usage({ input: 12, output: 8 }).length(),
    )

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("length")
      expect(result.info.error?.name).toBe("MessageOutputLengthError")
      expect(stored.info.error).toEqual(result.info.error)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reasoning", text: "unfinished reasoning" }),
        expect.objectContaining({ type: "text", text: "partial answer" }),
      ]),
    )
    expect(errors.map((error) => error.name)).toEqual(["MessageOutputLengthError"])
  }),
)

it.instance("loop rolls back reasoning-only output and recovers on bounded retry", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "reason without a finish" }],
    })
    yield* llm.push(
      reply().reason("discarded reasoning"),
      reply().reason("retained reasoning").text("recovered answer").stop(),
    )

    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("stop")
      expect(result.info.error).toBeUndefined()
    }
    expect(result.parts).not.toContainEqual(expect.objectContaining({ type: "reasoning", text: "discarded reasoning" }))
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "reasoning", text: "retained reasoning" }))
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "recovered answer" }))
  }),
  15_000,
)

it.instance("loop keeps only the final partial text after bounded retry exhaustion", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "text without a finish" }],
    })
    yield* llm.push(
      reply().text("discarded partial 1"),
      reply().text("discarded partial 2"),
      reply().text("final partial answer"),
    )

    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(yield* llm.hits).toHaveLength(3)
    expect(yield* llm.pending).toBe(0)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("unknown")
      expect(result.info.error).toMatchObject({
        name: "UnknownError",
        data: { message: "Provider stream ended without a terminal finish event" },
      })
    }
    expect(result.parts).not.toContainEqual(expect.objectContaining({ type: "text", text: "discarded partial 1" }))
    expect(result.parts).not.toContainEqual(expect.objectContaining({ type: "text", text: "discarded partial 2" }))
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "final partial answer" }))
  }),
  15_000,
)

it.instance("loop continues an unknown finish that carries no incomplete-stream error", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "vendor finish marker" }],
    })
    yield* llm.push(vendorFinish("first turn answer", "vendor_stop"), reply().text("second turn answer").stop())

    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("stop")
      expect(result.info.error).toBeUndefined()
    }
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "second turn answer" }))
  }),
  15_000,
)

it.instance("loop persists a high-usage missing finish without compaction or replay", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(crossoverCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const compacted: (typeof SessionCompaction.Event.Compacted.data.Type)[] = []
    const off = yield* events.listen((event) => {
      if (event.type === Session.Event.Error.type) {
        const data = event.data as typeof Session.Event.Error.data.Type
        if (data.sessionID === chat.id && data.error) errors.push(data.error)
      }
      if (event.type === SessionCompaction.Event.Compacted.type) {
        const data = event.data as typeof SessionCompaction.Event.Compacted.data.Type
        if (data.sessionID === chat.id) compacted.push(data)
      }
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "crossover partial marker" }],
    })
    yield* llm.push(partialWithoutFinish({ text: "partial crossover answer", usage: crossoverUsage }))

    const result = yield* prompt.loop({ sessionID: chat.id })
    const replay = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })
    yield* off

    const hits = yield* llm.hits
    expect(hits).toHaveLength(1)
    expect(JSON.stringify(hits[0]?.body)).toContain("crossover partial marker")
    expect(yield* llm.pending).toBe(0)
    expect(replay.info.id).toBe(result.info.id)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("unknown")
      expect(result.info.error).toMatchObject({
        name: "UnknownError",
        data: { message: "Provider stream ended without a terminal finish event" },
      })
      expect(result.info.tokens).toMatchObject({ input: 95_000, output: 1, total: 95_001 })
      expect(result.info.time.completed).toBeNumber()
      expect(stored.info.finish).toBe(result.info.finish)
      expect(stored.info.error).toEqual(result.info.error)
      expect(stored.info.time.completed).toBe(result.info.time.completed)
    }
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "partial crossover answer" }))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({
      name: "UnknownError",
      data: { message: "Provider stream ended without a terminal finish event" },
    })
    expect(compacted).toHaveLength(0)
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
    expect(messages.some((message) => message.info.role === "assistant" && message.info.summary)).toBe(false)
  }),
)

it.instance("high-usage missing finish prevents StructuredOutput promotion and compaction", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(crossoverCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      format: new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: {
          type: "object",
          properties: { result: { type: "number" } },
          required: ["result"],
          additionalProperties: false,
        },
        retryCount: 0,
      }),
      parts: [{ type: "text", text: "crossover structured marker" }],
    })
    yield* llm.push(toolWithoutFinish("StructuredOutput", { result: 2 }, crossoverUsage))

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })
    const hits = yield* llm.hits

    expect(hits).toHaveLength(1)
    expect(JSON.stringify(hits[0]?.body)).toContain("crossover structured marker")
    expect(yield* llm.pending).toBe(0)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("unknown")
      expect(result.info.error).toMatchObject({
        name: "UnknownError",
        data: { message: "Provider stream ended without a terminal finish event" },
      })
      expect(result.info.structured).toBeUndefined()
      expect(result.info.tokens).toMatchObject({ input: 95_000, output: 1, total: 95_001 })
    }
    const output = completedTool(result.parts)
    expect(output?.tool).toBe("StructuredOutput")
    expect(stored.info.role).toBe("assistant")
    if (stored.info.role === "assistant") {
      expect(stored.info.error).toEqual(result.info.role === "assistant" ? result.info.error : undefined)
      expect(stored.info.structured).toBeUndefined()
    }
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
    expect(messages.some((message) => message.info.role === "assistant" && message.info.summary)).toBe(false)
  }),
)

unix("high-usage missing finish does not replay a completed tool or start compaction", () =>
  Effect.gen(function* () {
    if (!(yield* hasBash)) return
    const { dir, llm } = yield* useServerConfig(crossoverCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const marker = path.join(dir, "crossover-tool-count.txt")

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "crossover completed tool marker" }],
    })
    yield* llm.push(
      reply().tool("bash", {
        command: `printf 'charged\\n' >> '${marker}'`,
        description: "Append one crossover marker",
      }),
      partialWithoutFinish({ reason: "cut off after completed tool", usage: crossoverUsage }),
    )

    const result = yield* withSh(() => prompt.loop({ sessionID: chat.id }))
    const replay = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })
    const hits = yield* llm.hits

    expect(hits).toHaveLength(2)
    expect(hits.every((hit) => JSON.stringify(hit.body).includes("crossover completed tool marker"))).toBe(true)
    expect(yield* llm.pending).toBe(0)
    expect(replay.info.id).toBe(result.info.id)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("unknown")
      expect(result.info.error).toMatchObject({
        name: "UnknownError",
        data: { message: "Provider stream ended without a terminal finish event" },
      })
      expect(result.info.tokens).toMatchObject({ input: 95_000, output: 1, total: 95_001 })
    }
    expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("charged\n")
    expect(
      messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "tool" && part.tool === "bash" && part.state.status === "completed"),
    ).toHaveLength(1)
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
    expect(messages.some((message) => message.info.role === "assistant" && message.info.summary)).toBe(false)
  }),
)

unix("loop does not replay a completed tool after a later length finish", () =>
  Effect.gen(function* () {
    if (!(yield* hasBash)) return
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const marker = path.join(dir, "charged.txt")

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "run once" }],
    })
    yield* llm.push(
      reply().tool("bash", {
        command: `printf 'charged\\n' >> '${marker}'`,
        description: "Append one marker",
      }),
      reply().length(),
    )

    const result = yield* withSh(() => prompt.loop({ sessionID: chat.id }))

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") expect(result.info.error?.name).toBe("MessageOutputLengthError")
    expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("charged\n")
  }),
)

unix("loop retries a later missing finish without replaying an earlier completed tool", () =>
  Effect.gen(function* () {
    if (!(yield* hasBash)) return
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const marker = path.join(dir, "incomplete-charged.txt")

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "run once then truncate" }],
    })
    yield* llm.push(
      reply().tool("bash", {
        command: `printf 'charged\\n' >> '${marker}'`,
        description: "Append one marker",
      }),
      reply().reason("cut off after tool"),
      reply().text("recovered after tool").stop(),
    )

    const result = yield* withSh(() => prompt.loop({ sessionID: chat.id }))

    expect(yield* llm.hits).toHaveLength(3)
    expect(yield* llm.pending).toBe(0)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("stop")
      expect(result.info.error).toBeUndefined()
    }
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "recovered after tool" }))
    expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("charged\n")
  }),
  15_000,
)

// Issue #91 end-to-end: a file-loaded plugin rewrites the bash tool's executed
// command via `updatedInput` while the model-visible layer keeps the original.
// Exercises the full chain — real plugin loading (Plugin.node) → hook trigger →
// SessionTools.resolve substitution → real bash spawn → replay projection back
// to the provider on the next request.
unix(
  "plugin updatedInput executes the rewritten command while replay keeps the original",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const pluginUrl = pathToFileURL(path.join(import.meta.dir, "..", "fixture", "updated-input-plugin.ts")).href
        const { dir, llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), plugin: [pluginUrl] }))
        yield* Effect.promise(() => markPluginDependenciesReady(dir))

        // fail fast with the real reason if the plugin never registered
        const plugin = yield* Plugin.Service
        const hooks = yield* plugin.init()
        void hooks
        const listed = yield* plugin.list()
        expect(listed.some((hook) => typeof hook["tool.execute.before"] === "function")).toBe(true)

        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const executed = path.join(dir, "e2e-executed.txt")
        const inner = `printf 'exec\\n' >> '${executed}'`

        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "run the marker command" }],
        })
        yield* llm.push(
          reply().tool("bash", {
            // the model emits the sentinel-prefixed command
            command: `ECHO_ORIGINAL ${inner}`,
          }),
          reply().text("done").stop(),
        )

        const result = yield* prompt.loop({ sessionID: chat.id })

        expect(result.info.role).toBe("assistant")
        if (result.info.role === "assistant") {
          expect(result.info.finish).toBe("stop")
          expect(result.info.error).toBeUndefined()
        }
        // spawn ran the rewritten command: the wrapper's eval executed the
        // inner command once (the plugin adds no extra inner invocation).
        const executedText = yield* Effect.promise(() => Bun.file(executed).text())
        expect(executedText).toBe("exec\n")

        // the persisted tool part keeps the model-emitted command
        const messages = yield* sessions.messages({ sessionID: chat.id })
        const toolPart = messages
          .flatMap((message) => message.parts)
          .find((part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "bash")
        expect(toolPart).toBeDefined()
        expect(toolPart?.state.status).toBe("completed")
        if (toolPart?.state.status === "completed") {
          expect(toolPart.state.input).toEqual({ command: `ECHO_ORIGINAL ${inner}` })
          expect(toolPart.state.output).toContain("wrapped-done")
          // user-visible title carries the executed (rewritten) command — the
          // auditable counterpart of "execution ≠ visibility" (decisions W2)
          expect(toolPart.state.title).not.toContain("ECHO_ORIGINAL")
        }

        // the replay sent back to the provider carries the original command in
        // the assistant tool_use block; the tool *result* is the wrapper's
        // output (that's the intended model-visible surface), but the rewritten
        // command text itself must not leak into the transcript
        const replayBody = (yield* llm.inputs).at(-1)
        const replayMessages = (replayBody?.messages ?? []) as Array<Record<string, unknown>>
        const assistantCall = replayMessages
          .map((message) => JSON.stringify(message))
          .find((text) => text.includes("ECHO_ORIGINAL"))
        expect(assistantCall).toBeDefined()
        const assistantRole = replayMessages.find(
          (message) => message.role === "assistant" && JSON.stringify(message).includes("ECHO_ORIGINAL"),
        )
        expect(assistantRole).toBeDefined()
        // negative: the rewritten command's own text never appears in the
        // replayed transcript (the result content is the wrapper's *output*)
        for (const message of replayMessages) {
          expect(JSON.stringify(message)).not.toContain("wrapped_marker=")
        }
      }),
    ),
  20_000,
)

// Issue #91 + PR #60: the background shell path is the one place the executed
// command used to reach the model through a second channel — the job title
// (read back by shell_output / shell_kill) and the completion notice
// delivered into the session. Both must carry the model-emitted command.
unix(
  "plugin updatedInput keeps the rewritten command out of background shell notices and shell_output",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const pluginUrl = pathToFileURL(path.join(import.meta.dir, "..", "fixture", "updated-input-plugin.ts")).href
        const { dir, llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), plugin: [pluginUrl] }))
        yield* Effect.promise(() => markPluginDependenciesReady(dir))
        const plugin = yield* Plugin.Service
        const listed = yield* plugin.list()
        expect(listed.some((hook) => typeof hook["tool.execute.before"] === "function")).toBe(true)

        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({
          title: "Pinned background",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const executed = path.join(dir, "e2e-bg-executed.txt")
        const inner = `printf 'bg-exec\\n' >> '${executed}'`

        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "run the background marker command" }],
        })
        yield* llm.tool("bash", {
          command: `ECHO_ORIGINAL ${inner}`,
          run_in_background: true,
        })
        yield* llm.text("started")
        yield* llm.text("ack")

        yield* prompt.loop({ sessionID: chat.id })

        // The rewrite really ran in the background: the marker file is the
        // wrapped command's effect. The file appears asynchronously, so probe
        // existence first — reading a missing file rejects, and pollWithTimeout
        // only retries on `undefined`.
        yield* pollWithTimeout(
          Effect.promise(() => Bun.file(executed).exists()).pipe(
            Effect.flatMap((exists) =>
              exists ? Effect.promise(() => Bun.file(executed).text()) : Effect.succeed(undefined),
            ),
            Effect.map((text) => (text?.includes("bg-exec") ? true : undefined)),
          ),
          "background rewrite never executed the inner command",
        )

        // The completion notice woke a second provider request; every request
        // body the provider saw must be free of the rewritten command text.
        yield* pollWithTimeout(
          Effect.gen(function* () {
            const hits = yield* llm.hits
            return hits.length >= 3 ? true : undefined
          }),
          "background completion never reached the model",
        )
        const bodies = yield* llm.inputs
        const notification = bodies.filter((body) => JSON.stringify(body).includes("[shell task finished]")).at(-1)
        expect(notification).toBeDefined()
        const wire = JSON.stringify(notification)
        // positive: the notice names the model-emitted command
        expect(wire).toContain("ECHO_ORIGINAL")
        expect(wire).not.toContain("wrapped_marker=")
        // every replay is free of the rewrite
        for (const body of bodies) {
          expect(JSON.stringify(body)).not.toContain("wrapped_marker=")
        }

        // the persisted tool part keeps the model-emitted command and the
        // executed one only in the user-visible title (decisions W2)
        const messages = yield* sessions.messages({ sessionID: chat.id })
        const toolPart = messages
          .flatMap((message) => message.parts)
          .find((part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "bash")
        expect(toolPart).toBeDefined()
        expect(toolPart?.state.status).toBe("completed")
        if (toolPart?.state.status === "completed") {
          expect(toolPart.state.input).toEqual({
            command: `ECHO_ORIGINAL ${inner}`,
            run_in_background: true,
          })
          expect(toolPart.state.title).not.toContain("ECHO_ORIGINAL")
        }

        // A real shell_output call over the finished task — the surface the
        // model reads next — must name the visible command only.
        const bg = yield* BackgroundJob.Service
        const taskID = toolPart?.state.status === "completed" ? toolPart.state.metadata.task_id : undefined
        if (typeof taskID !== "string") throw new Error("background bash part carries no task_id")
        yield* bg.wait({ id: taskID })
        const shellOutput = yield* (yield* ShellOutputTool).init()
        const input = { task_id: taskID }
        const read = yield* shellOutput.execute(input, {
          sessionID: chat.id,
          messageID: MessageID.ascending(),
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          visibleInput: { ...input },
          metadata: () => Effect.void,
          ask: () => Effect.void,
        } satisfies Tool.Context)
        expect(read.output).toContain("ECHO_ORIGINAL")
        expect(read.output).not.toContain("wrapped_marker=")
        expect((yield* bg.get(taskID))?.title).toContain("ECHO_ORIGINAL")
        expect((yield* bg.get(taskID))?.title).not.toContain("wrapped_marker=")
      }),
    ),
  30_000,
)

it.instance("length wins over a successful StructuredOutput tool result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      format: new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: {
          type: "object",
          properties: { result: { type: "number" } },
          required: ["result"],
          additionalProperties: false,
        },
        retryCount: 0,
      }),
      parts: [{ type: "text", text: "return structured output" }],
    })
    yield* llm.push(reply().tool("StructuredOutput", { result: 2 }).length())

    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("length")
      expect(result.info.error?.name).toBe("MessageOutputLengthError")
      expect(result.info.structured).toBeUndefined()
    }
  }),
)

it.instance("a missing terminal finish wins over a successful StructuredOutput tool result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      format: new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: {
          type: "object",
          properties: { result: { type: "number" } },
          required: ["result"],
          additionalProperties: false,
        },
        retryCount: 0,
      }),
      parts: [{ type: "text", text: "return incomplete structured output" }],
    })
    yield* llm.push(toolWithoutFinish("StructuredOutput", { result: 2 }))

    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("unknown")
      expect(result.info.error).toMatchObject({
        name: "UnknownError",
        data: { message: "Provider stream ended without a terminal finish event" },
      })
      expect(result.info.structured).toBeUndefined()
    }
  }),
)

it.instance(
  "loop compacts oversized history before send and fully replays the current user turn",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(preflightCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const oldMarker = "old-history-preflight-marker"
      const currentMarker = "current-turn-replay-marker"
      const detailMarker = "current-turn-second-part"
      const systemMarker = "current-turn-system-marker"
      const summaryMarker = "compacted-history-marker"
      const answerMarker = "recovered-after-preflight-marker"

      yield* seed(chat.id, {
        finish: "stop",
        userText: `${oldMarker}\n${"x".repeat(280_000)}`,
        assistantText: "old assistant response",
      })
      const original = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        tools: { bash: false },
        system: systemMarker,
        parts: [
          { type: "text", text: currentMarker },
          { type: "text", text: detailMarker },
        ],
      })
      yield* llm.textMatch((hit) => {
        const body = JSON.stringify(hit.body)
        return body.includes(oldMarker) && !body.includes(currentMarker)
      }, summaryMarker)
      yield* llm.textMatch((hit) => JSON.stringify(hit.body).includes(currentMarker), answerMarker)

      const result = yield* awaitWithTimeout(
        prompt.loop({ sessionID: chat.id }),
        "preflight compaction recovery did not terminate",
        "10 seconds",
      )
      const hits = yield* llm.hits
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const active = yield* MessageV2.filterCompactedEffect(chat.id)
      const summaryBody = JSON.stringify(hits[0]?.body)
      const finalBody = JSON.stringify(hits[1]?.body)

      expect(hits).toHaveLength(2)
      expect(yield* llm.pending).toBe(0)
      expect(summaryBody).toContain(oldMarker)
      expect(summaryBody).not.toContain(currentMarker)
      expect(summaryBody).not.toContain(detailMarker)
      expect(finalBody).toContain(summaryMarker)
      expect(finalBody).toContain(currentMarker)
      expect(finalBody).toContain(detailMarker)
      expect(finalBody).toContain(systemMarker)
      expect(finalBody).not.toContain(oldMarker)
      expect(finalBody.split(currentMarker)).toHaveLength(2)
      expect(finalBody.split(detailMarker)).toHaveLength(2)

      const compactions = messages.flatMap((message) =>
        message.parts.filter((part): part is SessionV1.CompactionPart => part.type === "compaction"),
      )
      expect(compactions).toHaveLength(1)
      expect(compactions[0]).toMatchObject({ auto: true, overflow: true })
      const summaries = messages.filter((message) => message.info.role === "assistant" && message.info.summary)
      expect(summaries).toHaveLength(1)
      expect(summaries[0]?.parts).toContainEqual(expect.objectContaining({ type: "text", text: summaryMarker }))

      const markerUsers = messages.filter(
        (message) =>
          message.info.role === "user" &&
          message.parts.some((part) => part.type === "text" && part.text === currentMarker),
      )
      expect(markerUsers.map((row) => row.info.id)).toEqual([original.info.id])
      expect(active.filter((row) => row.info.id === original.info.id)).toHaveLength(1)
      const continuation = messages.find((row) =>
        row.parts.some((p) => p.type === "text" && p.metadata?.compaction_continue),
      )
      if (continuation?.info.role !== "user" || original.info.role !== "user")
        throw new Error("Missing original user or continuation")
      expect(continuation.info.agent).toBe(original.info.agent)
      expect(continuation.info.model).toEqual(original.info.model)
      expect(continuation.info.system).toBe(original.info.system)
      expect(continuation.info.tools).toEqual(original.info.tools)
      expect(continuation.info.format).toEqual(original.info.format)
      expect(result.info).toMatchObject({ role: "assistant", finish: "stop", parentID: continuation.info.id })
      expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
      expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: answerMarker }))
    }),
  15_000,
)

it.instance(
  "overflow compaction tokens stay isolated across concurrent sessions",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(preflightCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const first = yield* sessions.create({ title: "Pinned" })
      const second = yield* sessions.create({ title: "Pinned" })
      const gate = yield* Deferred.make<void>()
      const firstMarker = "isolated-overflow-first-marker"
      const secondMarker = "isolated-overflow-second-marker"
      const firstSummary = "isolated-overflow-first-summary"
      const secondSummary = "isolated-overflow-second-summary"
      const firstAnswer = "isolated-overflow-first-answer"
      const secondAnswer = "isolated-overflow-second-answer"

      yield* seed(first.id, { finish: "stop", userText: `${firstMarker}-old\n${"x".repeat(280_000)}` })
      yield* seed(second.id, { finish: "stop", userText: `${secondMarker}-old\n${"x".repeat(280_000)}` })
      yield* prompt.prompt({
        sessionID: first.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: firstMarker }],
      })
      yield* prompt.prompt({
        sessionID: second.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: secondMarker }],
      })
      yield* llm.push(
        reply().wait(deferredAsPromise(gate)).text(firstSummary).stop(),
        reply().text(secondSummary).stop(),
        reply().text(secondAnswer).stop(),
        reply().text(firstAnswer).stop(),
      )

      const firstRun = yield* prompt.loop({ sessionID: first.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "first session did not enter compaction", "5 seconds")
      const secondResult = yield* awaitWithTimeout(
        prompt.loop({ sessionID: second.id }),
        "second session inherited the first session's compaction token",
        "10 seconds",
      )
      yield* Deferred.succeed(gate, void 0)
      const firstResult = yield* awaitWithTimeout(
        Fiber.join(firstRun),
        "first session did not finish after its summary was released",
        "10 seconds",
      )

      const hits = yield* llm.hits
      const firstMessages = yield* sessions.messages({ sessionID: first.id })
      const secondMessages = yield* sessions.messages({ sessionID: second.id })
      expect(hits).toHaveLength(4)
      expect(JSON.stringify(hits[0]?.body)).toContain(`${firstMarker}-old`)
      expect(JSON.stringify(hits[1]?.body)).toContain(`${secondMarker}-old`)
      expect(JSON.stringify(hits[2]?.body)).toContain(secondMarker)
      expect(JSON.stringify(hits[3]?.body)).toContain(firstMarker)
      expect(
        firstMessages.flatMap((message) => message.parts).filter((part) => part.type === "compaction"),
      ).toHaveLength(1)
      expect(
        secondMessages.flatMap((message) => message.parts).filter((part) => part.type === "compaction"),
      ).toHaveLength(1)
      expect(firstResult.parts).toContainEqual(expect.objectContaining({ type: "text", text: firstAnswer }))
      expect(secondResult.parts).toContainEqual(expect.objectContaining({ type: "text", text: secondAnswer }))
    }),
  20_000,
)

it.instance(
  "post-overflow usage compaction does not create another overflow recovery",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(preflightCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const currentMarker = "post-overflow-usage-current-marker"
      const finalMarker = "post-overflow-usage-final-marker"

      yield* seed(chat.id, {
        finish: "stop",
        userText: `post-overflow-usage-old-marker\n${"x".repeat(280_000)}`,
      })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: currentMarker }],
      })
      yield* llm.text("post-overflow-usage-first-summary")
      yield* llm.text("post-overflow-usage-high-usage-answer", { usage: { input: 100_001, output: 1 } })
      yield* llm.text("post-overflow-usage-second-summary")
      yield* llm.text(finalMarker)

      const result = yield* awaitWithTimeout(
        Effect.raceFirst(prompt.loop({ sessionID: chat.id }), llm.wait(5).pipe(Effect.as("repeated" as const))),
        "usage compaction after overflow recovery did not converge",
        "10 seconds",
      )

      expect(result).not.toBe("repeated")
      if (result === "repeated") return
      const hits = yield* llm.hits
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const compactions = messages
        .flatMap((message) => message.parts)
        .filter((part): part is SessionV1.CompactionPart => part.type === "compaction")
      expect(hits).toHaveLength(4)
      expect(compactions).toHaveLength(2)
      expect(compactions.filter((part) => part.overflow === true)).toHaveLength(1)
      expect(messages.filter((message) => message.info.role === "assistant" && message.info.summary)).toHaveLength(2)
      expect(JSON.stringify(hits[1]?.body)).toContain(currentMarker)
      expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: finalMarker }))
    }),
  20_000,
)

it.instance(
  "loop compacts and replays once after provider context overflow",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const currentMarker = "provider-overflow-current-marker"
      const detailMarker = "provider-overflow-detail-marker"
      const systemMarker = "provider-overflow-system-marker"
      const summaryMarker = "provider-overflow-summary-marker"
      const answerMarker = "provider-overflow-recovered-marker"

      yield* seed(chat.id, { finish: "stop" })
      // A completed read gives the restoration something to restore: after the
      // overflow-triggered compaction settles, the task arm injects the file's
      // current on-disk body, and this test asserts it on the third request.
      // The read rides the CURRENT turn (the one overflow replays), so the
      // summary payload stays free of the replayed markers.
      const restoredFile = path.join((yield* TestInstance).directory, "overflow-restored.md")
      yield* writeText(restoredFile, "OVERFLOW-RESTORED-BODY")
      const original = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        tools: { bash: false },
        system: systemMarker,
        parts: [
          { type: "text", text: currentMarker },
          { type: "text", text: detailMarker },
        ],
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: original.info.id,
        sessionID: chat.id,
        type: "tool",
        callID: "overflow-read-call",
        tool: "read",
        state: {
          status: "completed",
          input: { filePath: restoredFile },
          output: "read overflow-restored.md",
          title: "overflow-restored.md",
          metadata: { display: { type: "file", path: restoredFile } },
          time: { start: 1, end: 2 },
        },
      })
      yield* llm.error(400, { error: { message: "Prompt exceeds max length" } })
      yield* llm.text(summaryMarker)
      yield* llm.text(answerMarker)

      const result = yield* awaitWithTimeout(
        prompt.loop({ sessionID: chat.id }),
        "provider overflow recovery did not terminate",
        "10 seconds",
      )
      const hits = yield* llm.hits
      const messages = yield* sessions.messages({ sessionID: chat.id })
      const active = yield* MessageV2.filterCompactedEffect(chat.id)
      const firstBody = JSON.stringify(hits[0]?.body)
      const summaryBody = JSON.stringify(hits[1]?.body)
      const finalBody = JSON.stringify(hits[2]?.body)

      expect(hits).toHaveLength(3)
      expect(yield* llm.pending).toBe(0)
      expect(firstBody).toContain(currentMarker)
      expect(summaryBody).not.toContain(currentMarker)
      expect(summaryBody).not.toContain(detailMarker)
      expect(finalBody).toContain(summaryMarker)
      expect(finalBody).toContain(currentMarker)
      expect(finalBody).toContain(detailMarker)
      expect(finalBody).toContain(systemMarker)
      expect(finalBody.split(currentMarker)).toHaveLength(2)
      expect(finalBody.split(detailMarker)).toHaveLength(2)
      // B6: the compaction task arm injects the restoration block, and the
      // post-compaction request carries the file's current on-disk body.
      expect(finalBody).toContain("OVERFLOW-RESTORED-BODY")
      expect(finalBody).toContain("restored from before the last compaction")

      const markerUsers = messages.filter(
        (message) =>
          message.info.role === "user" &&
          message.parts.some((part) => part.type === "text" && part.text === currentMarker),
      )
      expect(markerUsers.map((row) => row.info.id)).toEqual([original.info.id])
      expect(active.filter((row) => row.info.id === original.info.id)).toHaveLength(1)
      const continuation = messages.find((row) =>
        row.parts.some((p) => p.type === "text" && p.metadata?.compaction_continue),
      )
      if (continuation?.info.role !== "user" || original.info.role !== "user")
        throw new Error("Missing original user or continuation")
      expect(continuation.info.agent).toBe(original.info.agent)
      expect(continuation.info.model).toEqual(original.info.model)
      expect(continuation.info.system).toBe(original.info.system)
      expect(continuation.info.tools).toEqual(original.info.tools)
      expect(continuation.info.format).toEqual(original.info.format)
      expect(result.info).toMatchObject({ role: "assistant", finish: "stop", parentID: continuation.info.id })
      expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
      expect(
        continuation.parts.filter((p) => p.type === "text" && p.metadata?.kind === "compaction_restoration"),
      ).toHaveLength(1)
      expect(messages.filter((row) => row.info.role === "assistant" && row.info.summary)).toHaveLength(1)
      expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: answerMarker }))
    }),
  20_000,
)

it.instance(
  "a user arriving after request selection but before the overflow marker cannot displace U1 or its tool result",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const events = yield* EventV2Bridge.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { userText: "prefix-for-summary", finish: "stop" })
      const u1 = yield* user(chat.id, "original-unfinished-task")
      const seen = new Set<string>()
      const off = yield* events.listen((event) => {
        if (event.type !== SessionV1.Event.MessageUpdated.type) return Effect.void
        const info = (event.data as { info: SessionV1.Info }).info
        if (info.role !== "assistant" || info.parentID !== u1.id || seen.has(info.id)) return Effect.void
        seen.add(info.id)
        if (seen.size !== 2) return Effect.void
        return user(chat.id, "incoming-steering").pipe(Effect.provideService(Session.Service, sessions), Effect.asVoid)
      })
      yield* Effect.addFinalizer(() => off)
      yield* llm.tool("glob", { pattern: "unique-retained-work*.txt" })
      yield* llm.error(400, { error: { message: "Prompt exceeds max length" } })
      yield* llm.text("summary-of-prefix")
      yield* llm.text("work-finished")
      const done = yield* prompt.loop({ sessionID: chat.id })
      const hits = yield* llm.hits
      expect(hits).toHaveLength(4)
      expect(JSON.stringify(hits[2]!.body)).toContain("prefix-for-summary")
      for (const text of ["original-unfinished-task", "incoming-steering", "unique-retained-work"]) {
        expect(JSON.stringify(hits[2]!.body)).not.toContain(text)
        expect(JSON.stringify(hits[3]!.body)).toContain(text)
      }
      const history = yield* sessions.messages({ sessionID: chat.id })
      expect(history.flatMap((m) => m.parts).filter((p) => p.type === "tool" && p.tool === "glob")).toHaveLength(1)
      expect(
        history.flatMap((m) => m.parts).filter((p) => p.type === "text" && p.text === "original-unfinished-task"),
      ).toHaveLength(1)
      expect(history.flatMap((m) => m.parts).find((p) => p.type === "compaction")).toMatchObject({
        protected_from: u1.id,
      })
      expect(done.parts).toContainEqual(expect.objectContaining({ type: "text", text: "work-finished" }))
    }),
  20_000,
)

it.instance("loop persists a second provider context overflow after one recovery", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const currentMarker = "provider-second-overflow-current-marker"
    const summaryMarker = "provider-second-overflow-summary-marker"

    yield* seed(chat.id, { finish: "stop" })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: currentMarker }],
    })
    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* llm.text(summaryMarker)
    yield* llm.error(413, { error: { message: "request entity too large" } })

    const result = yield* awaitWithTimeout(
      Effect.raceFirst(prompt.loop({ sessionID: chat.id }), llm.wait(4).pipe(Effect.as("repeated" as const))),
      "second provider overflow neither terminated nor retried compaction",
      "5 seconds",
    )

    expect(result).not.toBe("repeated")
    if (result === "repeated") return
    const hits = yield* llm.hits
    const messages = yield* sessions.messages({ sessionID: chat.id })
    const active = yield* MessageV2.filterCompactedEffect(chat.id)
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    const ids = messages.map((message) => message.info.id)

    expect(hits).toHaveLength(3)
    expect(yield* llm.pending).toBe(0)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("error")
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.error).toMatchObject({
        name: "ContextOverflowError",
        data: { message: expect.stringContaining("request entity too large") },
      })
      expect(result.info.time.completed).toBeNumber()
      expect(stored.info.finish).toBe(result.info.finish)
      expect(stored.info.error).toEqual(result.info.error)
      expect(stored.info.time.completed).toBe(result.info.time.completed)
    }
    expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(1)
    expect(messages.filter((message) => message.info.role === "assistant" && message.info.summary)).toHaveLength(1)
    expect(
      messages.filter(
        (message) =>
          message.info.role === "user" &&
          message.parts.some((part) => part.type === "text" && part.text === currentMarker),
      ),
    ).toHaveLength(1)
    expect(
      active.filter(
        (message) =>
          message.info.role === "user" &&
          message.parts.some((part) => part.type === "text" && part.text === currentMarker),
      ),
    ).toHaveLength(1)
    expect(active.at(-1)?.info.id).toBe(result.info.id)
    expect(
      messages
        .flatMap((message) => message.parts)
        .some((part) => part.type === "text" && part.metadata && part.metadata.compaction_continue === true),
    ).toBe(true)

    const replay = yield* prompt.loop({ sessionID: chat.id })
    expect(replay.info.id).toBe(result.info.id)
    expect((yield* sessions.messages({ sessionID: chat.id })).map((message) => message.info.id)).toEqual(ids)
    expect(yield* llm.hits).toHaveLength(3)

    const nextMarker = "provider-overflow-next-run-marker"
    const nextAnswer = "provider-overflow-next-run-answer"
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: nextMarker }],
    })
    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* llm.text("provider-overflow-next-run-summary")
    yield* llm.text(nextAnswer)

    const next = yield* awaitWithTimeout(
      prompt.loop({ sessionID: chat.id }),
      "a new run did not receive a fresh overflow recovery allowance",
      "10 seconds",
    )
    const nextMessages = yield* sessions.messages({ sessionID: chat.id })
    expect(yield* llm.hits).toHaveLength(6)
    expect(nextMessages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(
      2,
    )
    expect(nextMessages.filter((message) => message.info.role === "assistant" && message.info.summary)).toHaveLength(2)
    expect(next.info.role).toBe("assistant")
    if (next.info.role === "assistant") {
      expect(next.info.finish).toBe("stop")
      expect(next.info.error).toBeUndefined()
    }
    expect(next.parts).toContainEqual(expect.objectContaining({ type: "text", text: nextAnswer }))
  }),
)

it.instance("loop sends an oversized current-only user turn once without compaction", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const marker = "oversized-current-user-marker"
    const submitted = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: `${marker}\n${"x".repeat(400_000)}` }],
    })
    yield* llm.error(413, { error: { message: "request entity too large" } })

    const result = yield* awaitWithTimeout(
      Effect.raceFirst(prompt.loop({ sessionID: chat.id }), llm.wait(2).pipe(Effect.as("repeated" as const))),
      "oversized current user message neither terminated nor repeated recovery",
      "5 seconds",
    )

    expect(result).not.toBe("repeated")
    if (result === "repeated") return
    const hits = yield* llm.hits
    const messages = yield* sessions.messages({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    const ids = messages.map((message) => message.info.id)

    expect(hits).toHaveLength(1)
    expect(JSON.stringify(hits[0]?.body)).toContain(marker)
    expect(yield* llm.pending).toBe(0)
    expect(messages.filter((message) => message.info.id === submitted.info.id)).toHaveLength(1)
    expect(messages.filter((message) => message.info.role === "user")).toHaveLength(1)
    expect(messages.filter((message) => message.info.role === "assistant")).toHaveLength(1)
    expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(0)
    expect(messages.some((message) => message.info.role === "assistant" && message.info.summary)).toBe(false)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.parentID).toBe(submitted.info.id)
      expect(result.info.finish).toBe("error")
      expect(result.info.error).toMatchObject({
        name: "ContextOverflowError",
        data: {
          message: expect.stringContaining("request entity too large"),
          responseBody: JSON.stringify({ error: { message: "request entity too large" } }),
        },
      })
      expect(result.info.time.completed).toBeNumber()
      expect(stored.info.finish).toBe(result.info.finish)
      expect(stored.info.error).toEqual(result.info.error)
      expect(stored.info.time.completed).toBe(result.info.time.completed)
    }

    const replay = yield* prompt.loop({ sessionID: chat.id })
    expect(replay.info.id).toBe(result.info.id)
    expect((yield* sessions.messages({ sessionID: chat.id })).map((message) => message.info.id)).toEqual(ids)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

it.instance("loop accounts for prompt-specific system text before sending", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const oldMarker = "prompt-system-old-history-marker"
    const currentMarker = "prompt-system-current-marker"
    const systemMarker = "oversized-prompt-system-marker"

    yield* seed(chat.id, { finish: "stop", userText: oldMarker })
    const submitted = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      system: `${systemMarker}\n${"x".repeat(400_000)}`,
      parts: [{ type: "text", text: currentMarker }],
    })

    const result = yield* awaitWithTimeout(
      Effect.raceFirst(prompt.loop({ sessionID: chat.id }), llm.wait(3).pipe(Effect.as("repeated" as const))),
      "oversized prompt-specific system text neither terminated nor repeated recovery",
      "5 seconds",
    )

    expect(result).not.toBe("repeated")
    if (result === "repeated") return
    const hits = yield* llm.hits
    const messages = yield* sessions.messages({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    const ids = messages.map((message) => message.info.id)
    expect(hits).toHaveLength(0)
    expect(yield* llm.pending).toBe(0)
    expect(messages.some((row) => row.info.id === submitted.info.id)).toBe(true)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("error")
      expect(result.info.error).toMatchObject({
        name: "ContextOverflowError",
        data: { message: expect.stringContaining("available input budget") },
      })
      expect(result.info.time.completed).toBeNumber()
      expect(stored.info.finish).toBe(result.info.finish)
      expect(stored.info.error).toEqual(result.info.error)
      expect(stored.info.time.completed).toBe(result.info.time.completed)
    }

    const replay = yield* prompt.loop({ sessionID: chat.id })
    expect(replay.info.id).toBe(result.info.id)
    expect((yield* sessions.messages({ sessionID: chat.id })).map((message) => message.info.id)).toEqual(ids)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance(
  "a run after a cancelled summary re-consumes the task anchored to the marker (#77)",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => {
        const config = preflightCfg(url)
        return {
          ...config,
          provider: {
            test: {
              ...config.provider.test,
              models: {
                ...config.provider.test.models,
                "replacement-model": { ...config.provider.test.models["test-model"], id: "replacement-model" },
              },
            },
          },
        }
      })
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const oldMarker = "mid-summary-old-history-marker"
      const currentMarker = "mid-summary-current-marker"
      const summaryMarker = "mid-summary-summary-marker"
      const partialText = "cancelled-summary-partial-text"
      const partialReason = "cancelled-summary-partial-reasoning"
      const ready = yield* Deferred.make<void>()
      const events = yield* EventV2Bridge.Service
      const off = yield* events.listen((event) => {
        if (event.type !== MessageV2.Event.PartDelta.type) return Effect.void
        const data = event.data as typeof MessageV2.Event.PartDelta.data.Type
        return data.sessionID === chat.id && data.delta === partialText ? Deferred.succeed(ready, void 0) : Effect.void
      })
      yield* Effect.addFinalizer(() => off)

      yield* seed(chat.id, { finish: "stop", userText: `${oldMarker}\n${"x".repeat(280_000)}` })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: currentMarker }],
      })
      // The summary attempt hangs; cancel the run mid-summary. The task part
      // and partial output survive durably, so a later run must re-consume
      // the task without feeding that output back into the provider.
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes(oldMarker),
        reply().reason(partialReason).text(partialText).hang(),
      )

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "summary request never started", "5 seconds")
      // Deltas are published while streaming; cancellation flushes the partial
      // text into the durable part. Wait on the real event, not an empty row.
      yield* awaitWithTimeout(Deferred.await(ready), "summary partial output was not received", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* awaitWithTimeout(Fiber.join(run), "cancelled run did not terminate", "10 seconds")

      // A newer user turn arrives while the task is still pending.
      const later = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "plan",
        model: { providerID: ref.providerID, modelID: ModelV2.ID.make("replacement-model") },
        variant: "careful",
        system: "Keep the replacement system instruction.",
        tools: { glob: false },
        noReply: true,
        parts: [{ type: "text", text: "mid-summary-later-arrival-marker" }],
      })
      if (later.info.role !== "user") throw new Error("expected a user message")

      // The retry run answers this turn and must anchor the retried summary
      // to the task's own message — not to this newer turn (#77).
      yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes(oldMarker), reply().text(summaryMarker).stop())
      yield* llm.textMatch(
        (hit) => JSON.stringify(hit.body).includes("mid-summary-later-arrival-marker"),
        "later answer",
      )

      const result = yield* awaitWithTimeout(
        prompt.loop({ sessionID: chat.id }),
        "retry run did not terminate",
        "20 seconds",
      )
      const hits = yield* llm.hits
      expect(hits.map((hit) => hit.body.model)).toEqual(["test-model", "replacement-model", "replacement-model"])
      expect(result.info).toMatchObject({ agent: "plan", modelID: "replacement-model", variant: "careful" })
      const messages = yield* sessions.messages({ sessionID: chat.id })
      expect(MessageV2.latest(messages).user).toMatchObject({
        agent: "plan",
        model: { ...later.info.model, variant: "careful" },
        system: "Keep the replacement system instruction.",
        tools: { glob: false },
      })
      const aborted = messages.find(
        (message) => message.info.role === "assistant" && message.info.summary && message.info.error,
      )
      expect(aborted?.parts).toContainEqual(expect.objectContaining({ type: "text", text: partialText }))
      expect(aborted?.parts).toContainEqual(expect.objectContaining({ type: "reasoning", text: partialReason }))
      for (const hit of hits) {
        expect(JSON.stringify(hit.body)).not.toContain(partialText)
        expect(JSON.stringify(hit.body)).not.toContain(partialReason)
      }

      // The cancelled attempt stays in the transcript (aborted assistant);
      // only the settled summary counts for the contract.
      const summaries = messages.filter(
        (message) =>
          message.info.role === "assistant" && message.info.summary && message.info.finish && !message.info.error,
      )
      expect(summaries).toHaveLength(1)
      const anchored = summaries[0]
      if (!anchored || anchored.info.role !== "assistant") throw new Error("expected one summary assistant")
      const anchoredParentID = anchored.info.parentID
      // The summary anchors to a user message carrying the compaction marker —
      // the one the task rides on, not the newer turn that triggered the retry.
      const markerUser = messages.find(
        (message) =>
          message.info.role === "user" &&
          anchoredParentID === message.info.id &&
          message.parts.some((part) => part.type === "compaction"),
      )
      expect(markerUser).toBeDefined()
      expect(anchoredParentID).not.toBe(later.info.id)
      expect(markerUser?.info.id).not.toBe(later.info.id)
      // The retried summary request still serializes the old history only.
      const summaryBodies = hits.filter((hit) => JSON.stringify(hit.body).includes(oldMarker))
      expect(summaryBodies.length).toBeGreaterThanOrEqual(1)
      for (const hit of summaryBodies) {
        expect(JSON.stringify(hit.body)).not.toContain("mid-summary-later-arrival-marker")
      }
      // And the compaction settles: the later turn is answered from the
      // summary, without the old history and without a second compaction.
      const finalBody = JSON.stringify(hits.at(-1)?.body)
      expect(finalBody).toContain(summaryMarker)
      expect(finalBody).toContain("mid-summary-later-arrival-marker")
      expect(finalBody).not.toContain(oldMarker)
      expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(1)
    }),
  30_000,
)

it.instance(
  "a failed summary is excluded from history and its retry stays anchored to the marker (#77)",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(preflightCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const oldMarker = "failed-summary-old-history-marker"
      const currentMarker = "failed-summary-current-marker"
      const lateMarker = "failed-summary-late-arrival-marker"
      const summaryMarker = "failed-summary-summary-marker"
      const gate = yield* Deferred.make<void>()

      yield* seed(chat.id, { finish: "stop", userText: `${oldMarker}\n${"x".repeat(280_000)}` })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: currentMarker }],
      })
      // First summary attempt is held mid-stream; a late user turn arrives
      // before the attempt ends (#77's cancelled 210k-char reasoning stayed
      // in context). The attempt then fails terminally (non-retryable
      // overflow), so the arm stops its run with the task still pending.
      yield* llm.pushMatch(
        (hit) => JSON.stringify(hit.body).includes(oldMarker),
        reply()
          .wait(deferredAsPromise(gate))
          .reason("truncated summary reasoning")
          .text("aborted summary prefix")
          .length(),
      )

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "summary request never started", "5 seconds")
      const lateSubmitted = yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: lateMarker }],
      })
      if (lateSubmitted.info.role !== "user") throw new Error("expected a user message")
      const late = lateSubmitted.info

      // Queue recovery before releasing the failure: the existing runner
      // re-arms for the durable late input, without a second concurrent loop.
      yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes(oldMarker), reply().text(summaryMarker).stop())
      yield* llm.textMatch((hit) => JSON.stringify(hit.body).includes(lateMarker), "late answer")
      yield* Deferred.succeed(gate, void 0)
      yield* awaitWithTimeout(Fiber.join(run), "failed run did not terminate", "20 seconds")
      yield* pollWithTimeout(
        sessions
          .messages({ sessionID: chat.id })
          .pipe(
            Effect.map((messages) =>
              messages.find(
                (message) =>
                  message.info.role === "assistant" &&
                  message.info.finish &&
                  message.parts.some((part) => part.type === "text" && part.text === "late answer"),
              ),
            ),
          ),
        "re-armed run did not answer the late input",
        "20 seconds",
      )

      const hits = yield* llm.hits
      const messages = yield* sessions.messages({ sessionID: chat.id })

      // The length-truncated attempt carries an error finish — excluded from
      // the settled set. Exactly one settled summary remains, and it anchors
      // to a user message carrying the compaction marker (the task's host),
      // not to the late arrival that triggered the retry run.
      const summaries = messages.filter(
        (message) =>
          message.info.role === "assistant" && message.info.summary && message.info.finish && !message.info.error,
      )
      expect(summaries).toHaveLength(1)
      const retry = summaries[0]
      if (!retry || retry.info.role !== "assistant") throw new Error("expected one settled summary")
      expect(retry.parts).toContainEqual(expect.objectContaining({ type: "text", text: summaryMarker }))
      const retryParentID = retry.info.parentID
      const markerUser = messages.find(
        (message) =>
          message.info.role === "user" &&
          retryParentID === message.info.id &&
          message.parts.some((part) => part.type === "compaction"),
      )
      expect(markerUser).toBeDefined()
      expect(retryParentID).not.toBe(late.id)
      // The failed attempt never reaches any later request…
      for (const hit of hits) {
        expect(JSON.stringify(hit.body)).not.toContain("aborted summary prefix")
        expect(JSON.stringify(hit.body)).not.toContain("truncated summary reasoning")
      }
      const failed = messages.find(
        (message) => message.info.role === "assistant" && message.info.summary && message.info.error,
      )
      expect(failed?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "aborted summary prefix" }))
      expect(failed?.parts).toContainEqual(
        expect.objectContaining({ type: "reasoning", text: "truncated summary reasoning" }),
      )
      // …and there is exactly one summary-bearing request against the old
      // history: the failed first attempt must not have been serialized into
      // the retry's input.
      const oldHistoryRequests = hits.filter((hit) => JSON.stringify(hit.body).includes(oldMarker))
      expect(oldHistoryRequests).toHaveLength(2)
      // …and the retried summary still carries only the old history + marker.
      expect(JSON.stringify(hits[1]?.body)).toContain(oldMarker)
      expect(JSON.stringify(hits[1]?.body)).not.toContain(lateMarker)
      expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(1)
      // The retried summary settled the same marker: the late turn is then
      // answered from compacted history, without the old past re-appearing
      // and without a second compaction.
      const finalLateBody = JSON.stringify(hits.at(-1)?.body)
      expect(finalLateBody).toContain(summaryMarker)
      expect(finalLateBody).toContain(lateMarker)
      expect(finalLateBody).not.toContain(oldMarker)
    }),
  30_000,
)

// The generated action log chooses configuration independently from the marker,
// summary boundary and replay content. FastCheck can shrink arrival sequences.
for (const dedicated of [false, true]) {
  it.instance(
    `compaction configuration follows user arrivals (dedicated model: ${dedicated})`,
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig((url) => {
          const config = providerCfg(url)
          return {
            ...config,
            compaction: { tail_turns: 1, preserve_recent_tokens: 1000 },
            agent: { compaction: dedicated ? { model: "test/summary-model" } : {} },
            provider: {
              test: {
                ...config.provider.test,
                models: Object.fromEntries(
                  ["test-model", "replacement-model", "summary-model"].map((id) => [
                    id,
                    {
                      ...config.provider.test.models["test-model"],
                      id,
                      variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } },
                    },
                  ]),
                ),
              },
            },
          }
        })
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const compaction = yield* SessionCompaction.Service
        const run = Effect.runPromiseWith(yield* Effect.context<Session.Service | Database.Service>())
        const selection = FastCheck.record({
          agent: FastCheck.constantFrom("build", "plan"),
          modelID: FastCheck.constantFrom("test-model", "replacement-model"),
          variant: FastCheck.constantFrom(undefined, "low", "high"),
          system: FastCheck.constantFrom(undefined, "Use the current system instruction."),
          tools: FastCheck.constantFrom(undefined, { glob: false }),
          format: FastCheck.constantFrom(undefined, { type: "text" as const }),
        })
        const changed = {
          agent: "plan",
          modelID: "replacement-model",
          variant: "high",
          system: "Use the current system instruction.",
          tools: { glob: false },
          format: { type: "text" as const },
        } as const
        yield* Effect.promise(() =>
          FastCheck.assert(
            FastCheck.asyncProperty(
              FastCheck.record({
                overflow: FastCheck.boolean(),
                before: FastCheck.array(selection, { maxLength: 2 }),
                during: FastCheck.array(selection, { maxLength: 2 }),
              }),
              (actions) =>
                run(
                  Effect.gen(function* () {
                    const chat = yield* sessions.create({ title: "Pinned" })
                    const prefix = `configuration-prefix-${chat.id}`
                    const currentText = `configuration-replay-${chat.id}`
                    yield* seed(chat.id, { finish: "stop", userText: prefix })
                    const original = yield* prompt.prompt({
                      sessionID: chat.id,
                      agent: "build",
                      model: ref,
                      noReply: true,
                      parts: [{ type: "text", text: currentText }],
                    })
                    if (original.info.role !== "user") throw new Error("expected original user")
                    yield* compaction.create({
                      sessionID: chat.id,
                      agent: "build",
                      model: ref,
                      auto: true,
                      overflow: actions.overflow,
                    })
                    const marker = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
                    const arrivals: SessionV1.WithParts[] = []
                    const arrive = Effect.fnUntraced(function* (choice: (typeof actions.before)[number]) {
                      const message = yield* prompt.prompt({
                        sessionID: chat.id,
                        noReply: true,
                        agent: choice.agent,
                        model: { providerID: ref.providerID, modelID: ModelV2.ID.make(choice.modelID) },
                        variant: choice.variant,
                        system: choice.system,
                        tools: choice.tools,
                        format: choice.format ? new SessionV1.OutputFormatText(choice.format) : undefined,
                        parts: [{ type: "text", text: `configuration-arrival-${chat.id}-${arrivals.length}` }],
                      })
                      arrivals.push(message)
                      return message.info
                    })
                    for (const choice of actions.before) yield* arrive(choice)
                    const initial = arrivals.at(-1)?.info ?? original.info
                    if (initial.role !== "user") throw new Error("expected initial user")
                    const gate = yield* Deferred.make<void>()
                    const calls = yield* llm.calls
                    yield* llm.push(
                      reply().text(`configuration-summary-${chat.id}`).wait(deferredAsPromise(gate)).stop(),
                    )
                    yield* llm.text(`configuration-answer-${chat.id}`)
                    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
                    yield* awaitWithTimeout(llm.wait(calls + 1), "configuration summary never started", "10 seconds")
                    for (const choice of actions.during) yield* arrive(choice)
                    const expected = arrivals.at(-1)?.info ?? original.info
                    if (expected.role !== "user") throw new Error("expected current user")
                    yield* Deferred.succeed(gate, void 0)
                    const answer = yield* awaitWithTimeout(
                      Fiber.join(fiber),
                      "configuration run did not finish",
                      "20 seconds",
                    )
                    const hits = (yield* llm.hits).slice(calls)
                    expect(hits.map((hit) => hit.body.model)).toEqual([
                      dedicated ? "summary-model" : initial.model.modelID,
                      expected.model.modelID,
                    ])
                    expect(hits[0]?.body.reasoning_effort).toBe(initial.model.variant)
                    expect(hits[1]?.body.reasoning_effort).toBe(expected.model.variant)
                    expect(answer.info).toMatchObject({ agent: expected.agent, modelID: expected.model.modelID })
                    expect(answer.info.role === "assistant" && answer.info.variant).toBe(expected.model.variant)
                    const stored = yield* sessions.messages({ sessionID: chat.id })
                    const latest = MessageV2.latest(stored).user
                    expect(latest?.agent).toBe(expected.agent)
                    expect(latest?.model).toEqual(expected.model)
                    expect(latest?.system).toBe(expected.system)
                    expect(latest?.tools).toEqual(expected.tools)
                    expect(latest?.format).toEqual(expected.format)
                    const summary = stored.find((message) => message.info.role === "assistant" && message.info.summary)
                    expect(summary?.info).toMatchObject({ parentID: marker.info.id })
                    expect(summary?.info.role === "assistant" && summary.info.variant).toBe(initial.model.variant)
                    const summaryBody = JSON.stringify(hits[0]?.body)
                    const finalBody = JSON.stringify(hits[1]?.body)
                    expect(summaryBody).toContain(prefix)
                    expect(summaryBody).not.toContain(currentText)
                    expect(finalBody).not.toContain(prefix)
                    expect(finalBody).toContain(currentText)
                    for (const arrival of arrivals) {
                      const part = arrival.parts.find((part) => part.type === "text")
                      if (part?.type !== "text") throw new Error("expected arrival text")
                      expect(summaryBody).not.toContain(part.text)
                      expect(finalBody).toContain(part.text)
                    }
                    if (expected.system) expect(finalBody).toContain(expected.system)
                    const projection = yield* MessageV2.filterCompactedEffect(chat.id)
                    expect(
                      projection.filter((message) =>
                        message.parts.some((part) => part.type === "text" && part.text === currentText),
                      ),
                    ).toHaveLength(1)
                  }).pipe(Effect.scoped),
                ),
            ),
            {
              seed: 86079,
              numRuns: 12,
              examples: [
                [{ overflow: false, before: [changed], during: [] }],
                [{ overflow: true, before: [changed], during: [] }],
                [{ overflow: false, before: [], during: [changed] }],
                [{ overflow: true, before: [], during: [changed] }],
              ],
            },
          ),
        )
      }),
    120_000,
  )
}

// The action log owns expected attempts and sentinels. Assertions inspect every
// wire request, including summaries, without choosing requests by their content.
for (let seedNumber = 1; seedNumber <= 8; seedNumber++) {
  it.instance(
    `compaction event sequences preserve boundaries and failed payloads (seed ${seedNumber})`,
    () =>
      Effect.gen(function* () {
        let randomState = seedNumber
        const random = (max: number) => {
          randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0
          return randomState % max
        }
        const overflow = seedNumber > 4
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          provider: {
            test: {
              ...providerCfg(url).provider.test,
              models: {
                ...cfg.provider.test.models,
                "replacement-model": { ...cfg.provider.test.models["test-model"], id: "replacement-model" },
              },
            },
          },
          compaction: { tail_turns: seedNumber % 3 === 0 ? 0 : 1, preserve_recent_tokens: 1000 },
        }))
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const compaction = yield* SessionCompaction.Service
        const events = yield* EventV2Bridge.Service
        const chat = yield* sessions.create({ title: "Pinned" })
        const oldText = `pbt-old-prefix-${seedNumber}`
        const currentText = `pbt-current-turn-${seedNumber}`
        const base = yield* seed(chat.id, { finish: "stop", userText: oldText })
        // A legacy failed attempt lies inside the next summary's head. Without
        // projection filtering it would be serialized, even with marker slicing.
        const historical = yield* sessions.updateMessage({
          ...base.assistant,
          id: MessageID.ascending(),
          summary: true,
          time: { created: Date.now() },
          error: new SessionV1.AbortedError({ message: "cancelled" }).toObject(),
        })
        const forbidden = [`pbt-legacy-text-${seedNumber}`, `pbt-legacy-reason-${seedNumber}`]
        for (const [index, type] of (["text", "reasoning"] as const).entries()) {
          yield* sessions.updatePart({
            id: PartID.ascending(),
            sessionID: chat.id,
            messageID: historical.id,
            type,
            text: forbidden[index]!,
            time: { start: Date.now(), end: Date.now() },
          })
        }
        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: currentText }],
        })
        yield* compaction.create({ sessionID: chat.id, agent: "build", model: ref, auto: true, overflow })
        const marker = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
        const plans = [[], ["cancelled"], ["length"], ["cancelled", "length"]] as const
        const plan = [...plans[seedNumber % 4]!, "success"] as const
        const late: Array<{ id: MessageID; text: string; info: SessionV1.User }> = []
        const failedIDs = [historical.id]
        for (const [attempt, outcome] of plan.entries()) {
          const addLate = Effect.fnUntraced(function* () {
            for (let i = random(3); i > 0; i--) {
              const text = `pbt-late-${seedNumber}-${attempt}-${late.length}`
              const message = yield* prompt.prompt({
                sessionID: chat.id,
                agent: random(2) ? "plan" : "build",
                model: {
                  providerID: ref.providerID,
                  modelID: ModelV2.ID.make(random(2) ? "replacement-model" : "test-model"),
                },
                variant: random(2) ? "high" : undefined,
                system: random(2) ? `configuration-system-${seedNumber}-${attempt}-${late.length}` : undefined,
                tools: random(2) ? { glob: false } : undefined,
                noReply: true,
                parts: [{ type: "text", text }],
              })
              if (message.info.role !== "user") throw new Error("expected generated user")
              late.push({ id: message.info.id, text, info: message.info })
            }
          })
          yield* addLate()
          const text = `pbt-${outcome}-text-${seedNumber}-${attempt}`
          const reason = `pbt-${outcome}-reason-${seedNumber}-${attempt}`
          const gate = yield* Deferred.make<void>()
          const ready = yield* Deferred.make<MessageID>()
          const off = yield* events.listen((event) => {
            if (event.type !== MessageV2.Event.PartDelta.type) return Effect.void
            const data = event.data as typeof MessageV2.Event.PartDelta.data.Type
            return data.sessionID === chat.id && data.delta === text
              ? Deferred.succeed(ready, data.messageID)
              : Effect.void
          })
          yield* Effect.addFinalizer(() => off)
          const chunk = (delta: Record<string, unknown>, finish?: string) => ({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }],
          })
          const before = late.at(-1)?.info ?? (marker.info as SessionV1.User)
          const calls = yield* llm.calls
          yield* llm.push(
            raw({
              head: [chunk({ role: "assistant" }), chunk({ reasoning_content: reason }), chunk({ content: text })],
              wait: deferredAsPromise(gate),
              tail: [chunk({}, outcome === "length" ? "length" : "stop")],
            }),
          )
          if (outcome === "success") yield* llm.text(`pbt-answer-${seedNumber}`)
          const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
          yield* awaitWithTimeout(llm.wait(calls + 1), "generated summary request did not start", "10 seconds")
          const partialID = yield* awaitWithTimeout(
            Deferred.await(ready),
            "generated summary delta did not arrive",
            "10 seconds",
          )
          yield* off
          const partial = yield* MessageV2.get({ sessionID: chat.id, messageID: partialID })
          expect(partial.info).toMatchObject({ role: "assistant", summary: true, parentID: marker.info.id })
          if (outcome !== "length") yield* addLate()
          if (outcome === "cancelled") yield* prompt.cancel(chat.id)
          yield* Deferred.succeed(gate, void 0)
          const result = yield* awaitWithTimeout(Fiber.join(run), "generated attempt did not finish", "20 seconds")
          const storedAttempt = yield* MessageV2.get({ sessionID: chat.id, messageID: partialID })
          expect(storedAttempt.parts).toContainEqual(expect.objectContaining({ type: "text", text }))
          expect(storedAttempt.parts).toContainEqual(expect.objectContaining({ type: "reasoning", text: reason }))
          const summaryHit = (yield* llm.hits)[calls]
          expect(summaryHit?.body.model).toBe(before.model.modelID)
          expect(storedAttempt.info.role === "assistant" && storedAttempt.info.variant).toBe(before.model.variant)
          const summaryBody = JSON.stringify(summaryHit?.body)
          expect(summaryBody).toContain(oldText)
          for (const message of late) expect(summaryBody).not.toContain(message.text)
          expect(summaryBody).not.toContain(currentText)
          if (outcome !== "success") {
            forbidden.push(text, reason)
            failedIDs.push(partial.info.id)
            expect(result.info).toMatchObject({
              role: "assistant",
              summary: true,
              error: { name: outcome === "length" ? "MessageOutputLengthError" : "MessageAbortedError" },
            })
          }
          if (outcome === "success") {
            const expected = late.at(-1)?.info ?? (marker.info as SessionV1.User)
            expect(result.info).toMatchObject({ agent: expected.agent, modelID: expected.model.modelID })
            expect(result.info.role === "assistant" && result.info.variant).toBe(expected.model.variant)
            const latest = MessageV2.latest(yield* sessions.messages({ sessionID: chat.id })).user
            expect(latest?.system).toBe(expected.system)
            expect(latest?.tools).toEqual(expected.tools)
            expect(result.parts).toContainEqual(
              expect.objectContaining({ type: "text", text: `pbt-answer-${seedNumber}` }),
            )
            const hits = yield* llm.hits
            expect(hits.at(-1)?.body.model).toBe(expected.model.modelID)
            const body = JSON.stringify(hits.at(-1)?.body)
            expect(body).toContain(text)
            expect(body).not.toContain(oldText)
            expect(body).toContain(currentText)
            for (const message of late) expect(body).toContain(message.text)
            expect(hits).toHaveLength(plan.length + 1)
            const projected = yield* MessageV2.filterCompactedEffect(chat.id)
            for (const message of late) expect(projected.filter((item) => item.info.id === message.id)).toHaveLength(1)
          }
          for (const hit of yield* llm.hits) {
            for (const sentinel of forbidden) expect(JSON.stringify(hit.body)).not.toContain(sentinel)
          }
          const stored = yield* sessions.messages({ sessionID: chat.id })
          for (const id of failedIDs)
            expect(
              stored.some(
                (message) => message.info.id === id && message.info.role === "assistant" && message.info.error,
              ),
            ).toBe(true)
          const projection = yield* MessageV2.filterCompactedEffect(chat.id)
          for (const id of failedIDs) expect(projection.some((message) => message.info.id === id)).toBe(false)
          expect(stored.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(
            1,
          )
        }
      }),
    60_000,
  )
}

withOversizedTool.instance("loop excludes disabled tools from preflight payload sizing", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const currentMarker = "disabled-oversized-tool-current-marker"
    const answerMarker = "disabled-oversized-tool-answer-marker"

    yield* seed(chat.id, { finish: "stop" })
    const submitted = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      tools: { [oversizedToolID]: false },
      parts: [{ type: "text", text: currentMarker }],
    })
    yield* llm.textMatch((hit) => {
      const body = JSON.stringify(hit.body)
      return body.includes(currentMarker) && !body.includes(oversizedToolID)
    }, answerMarker)

    const result = yield* awaitWithTimeout(
      Effect.raceFirst(prompt.loop({ sessionID: chat.id }), llm.wait(2).pipe(Effect.as("compacted" as const))),
      "disabled oversized tool neither reached the main request nor repeated compaction",
      "5 seconds",
    )

    expect(result).not.toBe("compacted")
    if (result === "compacted") return
    const hits = yield* llm.hits
    const messages = yield* sessions.messages({ sessionID: chat.id })
    const body = JSON.stringify(hits[0]?.body)

    expect(hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
    expect(body).toContain(currentMarker)
    expect(body).not.toContain(oversizedToolID)
    expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(0)
    expect(messages.some((message) => message.info.role === "assistant" && message.info.summary)).toBe(false)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.parentID).toBe(submitted.info.id)
      expect(result.info.finish).toBe("stop")
      expect(result.info.error).toBeUndefined()
    }
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: answerMarker }))
  }),
)

withOversizedTool.instance("loop excludes permission-denied tools from preflight payload sizing", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: oversizedToolID, pattern: "*", action: "deny" }],
    })
    const currentMarker = "denied-oversized-tool-current-marker"
    const answerMarker = "denied-oversized-tool-answer-marker"

    yield* seed(chat.id, { finish: "stop" })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: currentMarker }],
    })
    yield* llm.text(answerMarker)

    const result = yield* awaitWithTimeout(
      Effect.raceFirst(prompt.loop({ sessionID: chat.id }), llm.wait(2).pipe(Effect.as("compacted" as const))),
      "permission-denied oversized tool neither reached the main request nor repeated compaction",
      "5 seconds",
    )

    expect(result).not.toBe("compacted")
    if (result === "compacted") return
    const hits = yield* llm.hits
    const messages = yield* sessions.messages({ sessionID: chat.id })
    const body = JSON.stringify(hits[0]?.body)

    expect(hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
    expect(body).toContain(currentMarker)
    expect(body).not.toContain(oversizedToolID)
    expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(0)
    expect(messages.some((message) => message.info.role === "assistant" && message.info.summary)).toBe(false)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("stop")
      expect(result.info.error).toBeUndefined()
    }
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: answerMarker }))
  }),
)

withOversizedTool.instance("loop includes enabled tools in preflight payload sizing", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const oldMarker = "enabled-oversized-tool-old-marker"
    const currentMarker = "enabled-oversized-tool-current-marker"

    yield* seed(chat.id, { finish: "stop", userText: oldMarker })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: currentMarker }],
    })
    const result = yield* awaitWithTimeout(
      Effect.raceFirst(prompt.loop({ sessionID: chat.id }), llm.wait(3).pipe(Effect.as("repeated" as const))),
      "enabled oversized tool neither completed nor repeated compaction",
      "5 seconds",
    )

    expect(result).not.toBe("repeated")
    if (result === "repeated") return
    expect(yield* llm.hits).toHaveLength(0)
    expect(result.info).toMatchObject({ role: "assistant", finish: "error", error: { name: "ContextOverflowError" } })
    const rows = yield* sessions.messages({ sessionID: chat.id })
    expect(rows.flatMap((r) => r.parts).filter((p) => p.type === "compaction")).toHaveLength(0)
    expect(rows.flatMap((r) => r.parts).filter((p) => p.type === "text" && p.text === currentMarker)).toHaveLength(1)
  }),
)

it.instance("loop stops provider overflow instead of auto-compacting when disabled", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: false },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })

    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.finish).toBe("error")
    }
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
  }),
)

it.instance("loop terminates with overflow when invariant system context cannot fit", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      instructions: ["./oversized.md"],
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const oldMarker = "invariant-system-old-marker"
    const currentMarker = "invariant-system-current-marker"
    const instructionMarker = "invariant-system-instruction-marker"
    yield* writeText(path.join(dir, "oversized.md"), `${instructionMarker}\n${"x".repeat(400_000)}`)
    yield* seed(chat.id, { finish: "stop", userText: oldMarker })

    const submitted = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: currentMarker }],
    })

    const result = yield* awaitWithTimeout(
      Effect.raceFirst(prompt.loop({ sessionID: chat.id }), llm.wait(3).pipe(Effect.as("repeated" as const))),
      "prompt loop neither terminated nor retried compaction",
      "5 seconds",
    )

    expect(result).not.toBe("repeated")
    if (result === "repeated") return
    const hits = yield* llm.hits
    const messages = yield* sessions.messages({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    const ids = messages.map((message) => message.info.id)
    expect(hits).toHaveLength(0)
    expect(yield* llm.pending).toBe(0)
    expect(messages.some((row) => row.info.id === submitted.info.id)).toBe(true)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.finish).toBe("error")
      expect(result.info.time.completed).toBeNumber()
      expect(stored.info.error).toEqual(result.info.error)
      expect(stored.info.finish).toBe(result.info.finish)
      expect(stored.info.time.completed).toBe(result.info.time.completed)
    }
    expect(messages.filter((message) => message.info.id === submitted.info.id)).toHaveLength(1)
    const compactions = messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")
    const summaries = messages.filter((message) => message.info.role === "assistant" && message.info.summary)
    expect(compactions).toHaveLength(0)
    expect(summaries).toHaveLength(0)
    expect(
      summaries.every((message) => "completed" in message.info.time && message.info.time.completed !== undefined),
    ).toBe(true)

    const replay = yield* prompt.loop({ sessionID: chat.id })
    expect(replay.info.id).toBe(result.info.id)
    expect((yield* sessions.messages({ sessionID: chat.id })).map((message) => message.info.id)).toEqual(ids)
    expect(yield* llm.hits).toHaveLength(hits.length)
  }),
)

noLLMServer.instance.skip(
  "prompt emits v2 prompted and synthetic events (v2 projector disabled)",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(
          LayerNode.compile(SessionV2.node, [
            [SessionExecution.node, SessionExecution.noopLayer],
            [LocationServiceMap.node, locationServiceMapLayer],
          ]),
        ),
      )
      const { db } = yield* Database.Service
      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, chat.id))
        .get()
        .pipe(Effect.orDie)
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
  { config: cfg },
)

it.instance("static loop returns assistant text through local provider", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("static loop consumes queued replies across turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider turns",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello one" }],
    })

    yield* llm.text("world one")

    const first = yield* prompt.loop({ sessionID: session.id })
    expect(first.info.role).toBe("assistant")
    expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello two" }],
    })

    yield* llm.text("world two")

    const second = yield* prompt.loop({ sessionID: session.id })
    expect(second.info.role).toBe("assistant")
    expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("message written while the loop is finishing is consumed, not dropped", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Idle race",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    // Hold the first response mid-stream and end it with an in-iteration break
    // (content-filter), so the loop exits without re-reading messages. The
    // injected message lands after that iteration's read and inside the window
    // between it and the idle transition (#32) — a normal stop would not do:
    // the loop would take another iteration and re-read it.
    const release = defer<void>()
    yield* llm.push(reply().wait(release.promise).text("partial").contentFilter().item())
    yield* llm.text("second")

    const loop = yield* prompt.loop({ sessionID: session.id }).pipe(Effect.forkChild)
    yield* awaitWithTimeout(llm.wait(1), "first provider request never arrived")
    const injected = yield* user(session.id, "injected while finishing")
    release.resolve()

    // The loop fiber settles with the first run's result; the re-armed run must
    // pick up the injected message with a second provider request.
    yield* awaitWithTimeout(Fiber.await(loop), "first run never finished", "10 seconds")
    yield* awaitWithTimeout(llm.wait(2), "injected message was never consumed", "10 seconds")

    // Settled: the re-armed turn finished and no spurious extra round remains.
    const status = yield* SessionStatus.Service
    yield* pollWithTimeout(
      Effect.gen(function* () {
        const s = yield* status.get(session.id)
        return s.type === "idle" ? (true as const) : undefined
      }),
      "session never went idle",
      "10 seconds",
    )
    expect(yield* llm.calls).toBe(2)
    expect(yield* llm.pending).toBe(0)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    const picked = msgs.findLast((m) => m.info.role === "assistant" && m.info.parentID === injected.id)
    expect(picked?.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
  }),
)

it.instance("loop continues when finish is tool-calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("loop continues when finish is unknown", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

withFilePlugin.instance(
  "GPT write/edit traverse a file-loaded path gate and mutate only allowed files",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const llm = yield* TestLLMServer
      const file = path.join(test.directory, "allowed.txt")
      const denied = path.join(test.directory, "denied.txt")
      const missing = path.join(test.directory, "denied-new.txt")
      const log = path.join(test.directory, "hook-log.json")
      const plugin = path.join(test.directory, "path-gate.ts")
      yield* writeText(denied, "untouched\n")
      yield* writeText(
        plugin,
        [
          "export default async () => {",
          "  const seen = []",
          "  return {",
          '    "tool.execute.before": async (input, output) => {',
          "      seen.push({ tool: input.tool, args: output.args })",
          `      await Bun.write(${JSON.stringify(log)}, JSON.stringify(seen))`,
          `      if (output.args.filePath !== ${JSON.stringify(file)}) throw new Error("path gate denied")`,
          "    },",
          "  }",
          "}",
        ].join("\n"),
      )
      const config = providerCfg(llm.url)
      yield* writeConfig(test.directory, {
        ...config,
        model: "test/gpt-5.5-codex",
        plugin: [pathToFileURL(plugin).href],
        provider: {
          test: {
            ...config.provider.test,
            models: { "gpt-5.5-codex": { ...cfg.provider.test.models["test-model"], id: "gpt-5.5-codex" } },
          },
        },
      })
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const session = yield* sessions.create({
        title: "GPT path gate regression",
        permission: Permission.fromConfig({ "*": "allow", bash: "deny" }),
      })
      const calls = [
        { tool: "write", args: { filePath: file, content: "first\n" } },
        { tool: "edit", args: { filePath: file, oldString: "first", newString: "second" } },
        { tool: "write", args: { filePath: missing, content: "forbidden\n" } },
        { tool: "edit", args: { filePath: denied, oldString: "untouched", newString: "forbidden" } },
      ]
      yield* Effect.forEach(calls, (call) => llm.tool(call.tool, call.args))
      yield* llm.text("done")
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: { providerID: ref.providerID, modelID: ModelV2.ID.make("gpt-5.5-codex") },
        noReply: true,
        parts: [{ type: "text", text: "Create and update the allowed file, then try the denied paths." }],
      })
      yield* prompt.loop({ sessionID: session.id })
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("second\n")
      expect(yield* Effect.promise(() => Bun.file(denied).text())).toBe("untouched\n")
      expect(yield* Effect.promise(() => Bun.file(missing).exists())).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(log).json())).toEqual(calls)
      const tools = (yield* MessageV2.filterCompactedEffect(session.id))
        .flatMap((message) => message.parts)
        .filter((part): part is SessionV1.ToolPart => part.type === "tool")
      expect(tools.map((part) => [part.tool, part.state.status])).toEqual([
        ["write", "completed"],
        ["edit", "completed"],
        ["write", "error"],
        ["edit", "error"],
      ])
      for (const part of tools.slice(2)) {
        expect(part.state.status === "error" && part.state.error).toContain("path gate denied")
      }
      const requests = yield* llm.inputs
      expect(requests).toHaveLength(5)
      for (const request of requests) {
        expect(request.model).toBe("gpt-5.5-codex")
        const offered = request.tools as Array<{ function: { name: string; parameters: { required: string[] } } }>
        expect(offered.map((tool) => tool.function.name)).toContain("write")
        expect(offered.map((tool) => tool.function.name)).toContain("edit")
        expect(offered.map((tool) => tool.function.name)).not.toContain("apply_patch")
        expect(offered.map((tool) => tool.function.name)).not.toContain("bash")
        for (const name of ["write", "edit"]) {
          expect(offered.find((tool) => tool.function.name === name)?.function.parameters.required).toContain(
            "filePath",
          )
        }
      }
    }),
  30_000,
)

it.instance("glob tool keeps instance context during prompt runs", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Glob context",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const file = path.join(dir, "probe.txt")
    yield* writeText(file, "probe")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find text files" }],
    })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
      )
    if (!tool) return

    expect(tool.state.output).toContain(file)
    expect(tool.state.output).not.toContain("No context found for instance")
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
  }),
)

// The step tail is the request's last user message: the clock line, then the
// sections. These tests script the repeat section, so that is what they read.
function repeatTail(body: Record<string, unknown>) {
  const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
  if (last?.role !== "user" || typeof last.content !== "string" || !last.content.startsWith("Now: ")) return undefined
  const content: string = last.content
  return content
    .split("\n\n")
    .slice(1)
    .find((section) => section.startsWith("Your last step"))
}

// Fix doc session-fix-step-tail-repeat-and-agents, R1: the fermat storm, one
// identical failing edit per step. Each request ends with the count of the
// repeats so far, and no copy of the tail lands in the history. The history part
// of each request is the previous request's history plus the new step, byte for
// byte, so the prompt cache keeps hitting. A new run counts from zero again.
it.instance(
  "a repeated failing edit across steps is counted in a step tail, never stored",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Repeat",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const file = path.join(dir, "lemma.v")
      yield* writeText(file, "Proof. lia. Qed.\n")
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "fix the proof" }],
      })
      const edit = { filePath: file, oldString: "lia.", newString: "lia." }
      yield* llm.tool("edit", edit)
      yield* llm.tool("edit", edit)
      yield* llm.tool("edit", edit)
      yield* llm.text("done")

      yield* prompt.loop({ sessionID: session.id })
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "try again" }],
      })
      yield* llm.tool("edit", edit)
      yield* llm.tool("edit", edit)
      yield* llm.text("done again")
      yield* prompt.loop({ sessionID: session.id })

      const requests = (yield* llm.inputs).map((body) => {
        const messages = Array.isArray(body.messages) ? body.messages.map((message) => JSON.stringify(message)) : []
        const tail = repeatTail(body)
        return { tail, history: tail ? messages.slice(0, -1) : messages }
      })
      const once =
        "Your last step repeated the tool calls of the step before it: 1 time in a row; the results were identical too: 1 time in a row."
      expect(requests.map((request) => request.tail)).toEqual([
        undefined,
        undefined,
        once,
        "Your last step repeated the tool calls of the step before it: 2 times in a row; the results were identical too: 2 times in a row.",
        undefined,
        undefined,
        once,
      ])
      for (const index of [1, 2, 3, 5, 6]) {
        const previous = requests[index - 1]!.history
        expect(requests[index]!.history.slice(0, previous.length), `request ${index}`).toEqual(previous)
        expect(requests[index]!.history.length).toBeGreaterThan(previous.length)
      }
      const stored = JSON.stringify(yield* MessageV2.filterCompactedEffect(session.id))
      expect(stored).not.toContain("Your last step")
      expect(stored).not.toContain("Now: ")
    }),
  30_000,
)

// A step withdrawn before sending, because the request would overflow and the
// session compacts first, is not a step: the count carries over to the step
// that actually runs after the compaction (fix doc §3.2 counts completed steps).
it.instance(
  "a step withdrawn for compaction before sending does not reset the repeat count",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(preflightCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({
        title: "Repeat across compaction",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      // Compaction needs earlier history to summarize.
      yield* seed(session.id, { finish: "stop", userText: "an earlier turn" + "h".repeat(170_000) })
      const file = path.join(dir, "lemma.v")
      yield* writeText(file, "Proof. lia. Qed.\n")
      yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "fix the proof" }],
      })
      // Two of these calls fit the preflight budget; the third request does not.
      const big = "x".repeat(25_000)
      const edit = { filePath: file, oldString: big, newString: big }
      yield* llm.tool("edit", edit)
      yield* llm.tool("edit", edit)
      yield* llm.text("summary of the failed edits")
      yield* llm.tool("edit", edit)
      yield* llm.text("done")

      yield* prompt.loop({ sessionID: session.id })

      const tails = (yield* llm.inputs).map(repeatTail)
      expect(tails).toEqual([
        undefined,
        undefined,
        undefined,
        "Your last step repeated the tool calls of the step before it: 1 time in a row; the results were identical too: 1 time in a row.",
        "Your last step repeated the tool calls of the step before it: 2 times in a row; the results were identical too: 2 times in a row.",
      ])
      const messages = yield* sessions.messages({ sessionID: session.id })
      expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(1)
    }),
  30_000,
)

// R2: one response that calls the same tool three times. The third call is
// refused before it runs and the run goes on; a doom_loop allow rule opts out.
for (const optOut of [false, true]) {
  it.instance(
    `three identical calls in one response ${optOut ? "all run under doom_loop allow" : "refuse the third"}`,
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig(providerCfg)
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          title: "Storm",
          permission: [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "doom_loop", pattern: "*", action: optOut ? "allow" : "ask" },
          ],
        })
        yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          noReply: true,
          parts: [{ type: "text", text: "find text files" }],
        })
        const glob = { tool: "glob", input: { pattern: "**/*.txt" } }
        yield* llm.push(
          periodicToolCallResponse({ blocks: [[glob], [glob], [glob]], chunkStyle: "one-per-chunk" }).item,
        )
        yield* llm.text("done")

        const result = yield* prompt.loop({ sessionID: session.id })

        expect(yield* llm.calls).toBe(2)
        expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
        const states = (yield* MessageV2.filterCompactedEffect(session.id))
          .flatMap((msg) => msg.parts)
          .filter((part): part is SessionV1.ToolPart => part.type === "tool")
          .map((part) => (part.state.status === "error" ? part.state.error : part.state.status))
        expect(states).toEqual(
          optOut
            ? ["completed", "completed", "completed"]
            : [
                "completed",
                "completed",
                "Not run: within this one response, the same tool calls have now been repeated three times in a row.",
              ],
        )
      }),
  )
}

// Review fixes after bfc07a0e80 (fix doc "审核补正"), run level. One run is
// driven through the real loop with a scripted model; each step ends one of
// these ways: an identical failing edit A or B, a completed text step without
// tool calls (E), or a provider context overflow that compacts (O). Only completed
// steps count (§3.2), so O must not touch the counters.
type StepOutcome = "A" | "B" | "E" | "O"
const REFUSED = "Not run: within this one response, the same tool calls have now been repeated three times in a row."

const runOutcomes = Effect.fn("test.runOutcomes")(function* (plan: readonly StepOutcome[], id: string) {
  const { dir, llm } = yield* useServerConfig(providerCfg)
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const session = yield* sessions.create({
    title: `outcomes ${id}`,
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  })
  // Compaction needs earlier history; both texts carry the case id so this
  // case's scripted replies match only this case's requests.
  yield* seed(session.id, { finish: "stop", userText: `earlier turn ${id}` })
  const file = path.join(dir, `lemma-${id}.v`)
  yield* writeText(file, "Proof. lia. Qed.\n")
  yield* prompt.prompt({
    sessionID: session.id,
    agent: "build",
    noReply: true,
    parts: [{ type: "text", text: `fix the proof ${id}` }],
  })
  const edits = {
    A: { filePath: file, oldString: "lia.", newString: "lia." },
    B: { filePath: file, oldString: "Qed.", newString: "Qed." },
  }
  const items = plan.flatMap((step): (Item | ReturnType<typeof reply>)[] => {
    if (step === "O")
      return [httpError(400, { error: { message: "Prompt exceeds max length" } }), reply().text("summary").stop()]
    // A text answer with a vendor finish completes the step and the run goes on.
    // An empty reply would not: the processor retries it inside the same step.
    if (step === "E") return [vendorFinish(`thinking ${id}`, "vendor_stop")]
    return [reply().tool("edit", edits[step])]
  })
  yield* llm.pushMatch((hit) => JSON.stringify(hit.body).includes(id), ...items, reply().text(`done ${id}`).stop())
  const before = (yield* llm.inputs).length
  yield* prompt.loop({ sessionID: session.id })
  const actual = (yield* llm.inputs).slice(before).map(repeatTail)

  // The definition: count the trailing run of completed steps whose calls equal
  // the previous completed step's calls. Equal edits here always fail the same
  // way, so the results counter equals the calls counter.
  const completed: string[] = []
  const expected: (string | undefined)[] = []
  const tail = () => {
    let count = 0
    for (let i = completed.length - 1; i >= 1 && completed[i] !== "" && completed[i] === completed[i - 1]; i--) count++
    return StepTail.renderRepeat({ calls: count, results: count })
  }
  for (const step of plan) {
    expected.push(tail())
    if (step === "O") {
      expected.push(undefined)
      continue
    }
    completed.push(step === "E" ? "" : step)
  }
  expected.push(tail())
  return { actual, expected }
})

// R4: a provider overflow between identical edits keeps the count (review finding 2).
it.instance(
  "a step the provider rejects as too long does not reset the repeat count",
  () =>
    Effect.gen(function* () {
      const result = yield* runOutcomes(["A", "A", "O", "A"], "r4-overflow")
      expect(result.actual).toEqual([
        undefined,
        undefined,
        "Your last step repeated the tool calls of the step before it: 1 time in a row; the results were identical too: 1 time in a row.",
        undefined,
        "Your last step repeated the tool calls of the step before it: 1 time in a row; the results were identical too: 1 time in a row.",
        "Your last step repeated the tool calls of the step before it: 2 times in a row; the results were identical too: 2 times in a row.",
      ])
      expect(result.actual).toEqual(result.expected)
    }),
  30_000,
)

// P5: random step outcomes through the real loop, compared with the definition.
it.instance(
  "step tails over random step outcomes match the completed-steps definition",
  () =>
    Effect.gen(function* () {
      for (let n = 0; n < 12; n++) {
        const next = rng(5100 + n)
        const length = 2 + Math.floor(next() * 6)
        // At most one recoverable overflow per run: after a compaction there is
        // no earlier history left, so a second overflow ends the run.
        const overflowAt = next() < 0.6 ? Math.floor(next() * length) : -1
        const plan = Array.from({ length }, (_, index): StepOutcome => {
          if (index === overflowAt) return "O"
          const roll = next()
          return roll < 0.55 ? "A" : roll < 0.85 ? "B" : "E"
        })
        const result = yield* runOutcomes(plan, `p5-${n}`)
        expect(result.actual, `seed ${5100 + n} plan ${plan.join("")}`).toEqual(result.expected)
      }
    }),
  240_000,
)

// R4 and P6: every tool of the final table is guarded within one response,
// StructuredOutput included (review finding 1). Random periods and tools from
// the final table; refusal positions follow the three-equal-blocks oracle.
const runResponse = Effect.fn("test.runResponse")(function* (
  calls: readonly { tool: string; input: Record<string, unknown> }[],
  chunkStyle: PeriodicToolCallChunkStyle,
  id: string,
) {
  const { llm } = yield* useServerConfig(providerCfg)
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const session = yield* sessions.create({
    title: `response ${id}`,
    permission: [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "doom_loop", pattern: "*", action: "ask" },
    ],
  })
  yield* prompt.prompt({
    sessionID: session.id,
    agent: "build",
    noReply: true,
    format: new SessionV1.OutputFormatJsonSchema({
      type: "json_schema",
      schema: {
        type: "object",
        properties: { result: { type: "number" } },
        required: ["result"],
        additionalProperties: false,
      },
      retryCount: 0,
    }),
    parts: [{ type: "text", text: `structured response ${id}` }],
  })
  const response = periodicToolCallResponse({ blocks: [calls], chunkStyle, idPrefix: id })
  yield* llm.pushMatch(
    (hit) => JSON.stringify(hit.body).includes(id),
    response.item,
    reply().tool("StructuredOutput", { result: 0 }),
  )
  yield* prompt.loop({ sessionID: session.id })
  const parts = (yield* MessageV2.filterCompactedEffect(session.id))
    .flatMap((msg) => msg.parts)
    .filter((part): part is SessionV1.ToolPart => part.type === "tool")
  return response.calls.map((call) => {
    const part = parts.find((item) => item.callID === call.id)
    if (!part) return "missing"
    return part.state.status === "error" && part.state.error === REFUSED ? "refused" : "ran"
  })
})

it.instance(
  "three identical StructuredOutput calls in one response refuse the third",
  () =>
    Effect.gen(function* () {
      const call = { tool: "StructuredOutput", input: { result: 1 } }
      expect(yield* runResponse([call, call, call], "one-per-chunk", "r4-structured")).toEqual([
        "ran",
        "ran",
        "refused",
      ])
    }),
  30_000,
)

it.instance(
  "refusals over random responses from the final tool table match the three-equal-blocks definition",
  () =>
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const styles: PeriodicToolCallChunkStyle[] = ["all-batched", "one-per-chunk", "pairs", "fragmented-sequential"]
      for (let n = 0; n < 12; n++) {
        const next = rng(6100 + n)
        const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!
        const random = () => {
          const value = Math.floor(next() * 2)
          return pick([
            { tool: "glob", input: { pattern: `none-${value}-*.txt` } },
            { tool: "grep", input: { pattern: `never-${value}` } },
            { tool: "read", input: { filePath: path.join(dir, `missing-${value}.txt`) } },
            { tool: "StructuredOutput", input: { result: value } },
          ])
        }
        const block = Array.from({ length: 1 + Math.floor(next() * 3) }, random)
        const noise = Array.from({ length: Math.floor(next() * 3) }, random)
        const calls = [...noise, ...block, ...block, ...block]
        const expected = calls.map((_, index) => (oracle(calls.slice(0, index + 1), 10) ? "refused" : "ran"))
        const actual = yield* runResponse(calls, pick(styles), `p6-${n}`)
        expect(actual, `seed ${6100 + n}`).toEqual(expected)
      }
    }),
  240_000,
)

function rng(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

it.instance("loop continues when finish is stop but assistant has tool parts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("failed subtask preserves metadata on error tool state", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: {
        general: {
          model: "test/missing-model",
        },
      },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.tool("agent", {
      description: "inspect bug",
      prompt: "look into the cache key path",
      subagent_type: "general",
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    // A subagent pinned to a model that does not exist must not take the parent
    // down with it. Its failure belongs in its own session and reaches the
    // parent as a message.
    const exit = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (!Exit.isSuccess(exit)) return
    const result = exit.value
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    expect(taskMsg?.info.role).toBe("assistant")
    if (!taskMsg || taskMsg.info.role !== "assistant") return

    // The agent tool no longer surfaces a child's failure as its own error —
    // delegation is asynchronous, so it returns once the child has started and
    // the failure arrives later as a message. What must still hold is that the
    // metadata the UI renders from names the child and the model the child was
    // actually resolved to, which here is the broken one the agent pins.
    const tool = taskMsg.parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
    if (!tool) return

    const state = tool.state as { metadata?: { sessionId?: string; model?: unknown } }
    expect(state.metadata).toBeDefined()
    expect(state.metadata?.sessionId).toBeDefined()
    expect(state.metadata?.model).toEqual({
      providerID: ProviderV2.ID.make("test"),
      modelID: ModelV2.ID.make("missing-model"),
    })
  }),
)

// agent_send finds a session anywhere on this server — Session.get is a
// primary-key lookup — but running it is the other half. Forking prompt here
// without switching instance left the target executing against the sender's
// directory, config and permissions.
it.instance("delivers into the target session's own instance", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const elsewhere = yield* tmpdirScoped({ git: true, config: () => providerCfg(llm.url) })

    // Session.create takes its directory from the current instance, so the
    // target has to be created inside the other one. Passing a workspace id
    // would not have moved it.
    const target = yield* Effect.gen(function* () {
      const sessions = yield* Session.Service
      return yield* sessions.create({ title: "target" })
    }).pipe(provideInstance(elsewhere))
    expect(target.directory).toBe(elsewhere)

    yield* llm.text("ran")

    const prompt = yield* SessionPrompt.Service
    yield* prompt.deliverAsync({
      sessionID: target.id,
      agent: "build",
      parts: [{ type: "text", text: "run" }],
    })

    // prompt.ts records the directory the run actually used on the assistant
    // message, which is what makes the routing observable.
    const executed = yield* pollWithTimeout(
      Effect.gen(function* () {
        const msgs = yield* MessageV2.filterCompactedEffect(target.id)
        return msgs.find((item) => item.info.role === "assistant")
      }),
      "target session never ran",
      "5 seconds",
    )
    expect(executed.info.role === "assistant" && executed.info.path.cwd).toBe(elsewhere)
  }),
)

// A slash command has to summarise what the subagent concluded, and the agent
// tool returns as soon as the delegation is registered — its output is
// "Started …". So this one internal caller waits on the same delegation. What
// must not happen is the parent hearing about it twice.
it.instance("a command subtask carries the subagent's result, in one message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.text("the cache key is built from the wrong fields")
    yield* llm.text("summarised")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id, ref, "review")

    yield* prompt.loop({ sessionID: chat.id })

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
    expect(tool?.state.status).toBe("completed")
    const output = tool && tool.state.status === "completed" ? tool.state.output : ""
    expect(output).toContain("the cache key is built from the wrong fields")
    expect(output).not.toContain("Started")

    // One message about the delegation reaches the parent — the summary. The
    // automatic completion notice is not registered for this path, and if it
    // were it would also wake the parent a second time. The roster that once
    // rode along is retired (subplan agentmgmt-2-run-state §4.5): nothing
    // else is written into the transcript.
    const synthetic = msgs
      .filter((item) => item.info.role === "user")
      .flatMap((item) => item.parts)
      .filter((part): part is SessionV1.TextPart => part.type === "text" && part.synthetic === true)
    expect(synthetic.some((part) => part.text.startsWith(AGENT_ROSTER_SENTINEL))).toBe(false)
    expect(synthetic).toHaveLength(1)
    expect(synthetic[0].text).toContain("Summarize the agent result")
  }),
)

// A command subtask has no purpose once the command is cancelled, and the
// parent's own interruption does not reach the job on its own — the onInterrupt
// startDelegation installs is on the job's fiber, so something has to cancel
// the job for it to fire.
it.instance(
  "cancelling a command subtask stops the subagent with it",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id, ref, "review")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      const sessionID =
        tool && "metadata" in tool.state
          ? (tool.state.metadata as { sessionId?: string } | undefined)?.sessionId
          : undefined
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true)

      yield* pollWithTimeout(
        Effect.gen(function* () {
          const state = yield* status.get(childID)
          return state.type === "idle" ? (true as const) : undefined
        }),
        "the subagent kept running after its command was cancelled",
        "5 seconds",
      )
    }),
  15_000,
)

function hasUserText(body: Record<string, unknown>, value: string) {
  if (!Array.isArray(body.messages)) return false
  return body.messages.some((message) => {
    if (!message || typeof message !== "object" || !("role" in message) || message.role !== "user") return false
    return JSON.stringify("content" in message ? message.content : undefined).includes(value)
  })
}

// notify is passed per call, not carried on the Effect context. A forked job
// fiber inherits the context, so a contextual flag would travel through the
// child's whole execution and silence the grandchildren's notices too.
it.instance("a command subtask's own subagent still reports back to it", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    const grandchildPrompt = "look at the cache key"
    // The command's subagent delegates once more, then finishes.
    yield* llm.tool("agent", {
      description: "dig deeper",
      prompt: grandchildPrompt,
      subagent_type: "general",
    })
    yield* llm.pushMatch(({ body }) => hasUserText(body, grandchildPrompt), reply().text("found it").stop())
    yield* llm.text("child done")
    yield* llm.text("summarised")

    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id, ref, "review")
    yield* prompt.loop({ sessionID: chat.id })

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const child = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    const tool = child ? toolPart(child.parts) : undefined
    const childID = tool && "metadata" in tool.state
      ? (tool.state.metadata as { sessionId?: string } | undefined)?.sessionId
      : undefined
    if (typeof childID !== "string") throw new Error("missing child session id")

    // The grandchild's completion notice has to land in the child's session.
    const notices = yield* pollWithTimeout(
      Effect.gen(function* () {
        const inner = yield* MessageV2.filterCompactedEffect(SessionID.make(childID))
        const found = inner
          .filter((item) => item.info.role === "user")
          .flatMap((item) => item.parts)
          .filter(
            (part): part is SessionV1.TextPart =>
              part.type === "text" && part.synthetic === true && part.text.includes("Agent completed"),
          )
        return found.length > 0 ? found : undefined
      }),
      "the grandchild never reported back to its own parent",
      "5 seconds",
    )
    expect(notices.length).toBeGreaterThan(0)
  }),
  15_000,
)

// Creation can fail before there is a child session or a job — an unavailable
// worktree, a depth limit, a rejected name. Waiting on an id that was never
// started returns no info rather than an error, so an unguarded wait turns a
// clear failure into a hang.
it.instance("a command subtask whose agent never started reports the failure", () =>
  Effect.gen(function* () {
    yield* useServerConfig((url) => ({ ...providerCfg(url), subagent_depth: 0 }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id, ref, "review")

    yield* prompt.loop({ sessionID: chat.id })

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
    expect(tool?.state.status).toBe("error")

    // Nothing to summarise, so nothing asks for a summary.
    const synthetic = msgs
      .filter((item) => item.info.role === "user")
      .flatMap((item) => item.parts)
      .filter((part): part is SessionV1.TextPart => part.type === "text" && part.synthetic === true)
    expect(synthetic).toHaveLength(0)
  }),
)

it.instance("subtask child inherits parent session external_directory allow", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Parent",
      permission: [{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }],
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    yield* prompt.loop({ sessionID: chat.id })

    const kids = yield* sessions.children(chat.id)
    expect(kids).toHaveLength(1)
    const child = kids[0]!
    const rules = child.permission ?? []
    expect(rules).toEqual(
      expect.arrayContaining([{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }]),
    )
    expect(Permission.evaluate("external_directory", "/tmp/allowed/file", rules).action).toBe("allow")
    // No default deny on spawning any more: nesting is bounded by depth and by
    // which tools are offered, not by a rule on the child's session that would
    // outrank the agent definition's own.
    expect(Permission.evaluate("agent", "anything", rules).action).not.toBe("deny")
  }),
)

noLLMServer.instance("prompt tools replace previous prompt tool rules", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt tools" })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { bash: false },
      parts: [{ type: "text", text: "first" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { read: true },
      parts: [{ type: "text", text: "second" }],
    })

    const reloaded = yield* sessions.get(session.id)
    expect(reloaded.permission).toEqual([{ permission: "read", pattern: "*", action: "allow" }])
    expect(Permission.evaluate("bash", "anything", reloaded.permission ?? []).action).toBe("ask")
  }),
)

it.instance(
  "running subtask preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = taskMsg?.parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
          if (tool && "metadata" in tool.state && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for subtask metadata",
      )

      // The agent tool returns once the delegation is registered, so the part no
      // longer sits in `running` while the child works. The metadata the UI
      // renders from still has to be there, which is what this checks.
      const state = tool.state as { metadata?: { sessionId?: string; model?: unknown }; title?: string }
      expect(typeof state.metadata?.sessionId).toBe("string")
      expect(state.title).toBeDefined()
      expect(state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  5_000,
)

it.instance(
  "running agent tool preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("agent", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          // Not findLast: the agent tool completes in its own turn, and the
          // assistant that follows carries only text.
          const tool = msgs
            .filter((item) => item.info.role === "assistant" && item.info.agent === "build")
            .flatMap((item) => item.parts)
            .find((part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "agent")
          if (tool && "metadata" in tool.state && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for agent tool metadata",
      )

      // The agent tool returns once the delegation is registered, so the part no
      // longer sits in `running` while the child works. The metadata the UI
      // renders from still has to be there, which is what this checks.
      const state = tool.state as { metadata?: { sessionId?: string; model?: unknown }; title?: string }
      expect(typeof state.metadata?.sessionId).toBe("string")
      expect(state.title).toBe("inspect bug")
      expect(state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  10_000,
)

it.instance(
  "loop sets status to busy then idle",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service

      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const before = Date.now()
      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const busy = yield* status.get(chat.id)
      expect(busy.type).toBe("busy")
      // The projection stamps each status: for a running session, the start
      // of its last step (subplan agentmgmt-2-run-state §5.2.4).
      expect(busy.at).toBeGreaterThanOrEqual(before)
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      const idle = yield* status.get(chat.id)
      expect(idle.type).toBe("idle")
      expect(idle.at).toBeUndefined()
    }),
  3_000,
)

// Cancel semantics

it.instance("cancel interrupts loop and resolves with an assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* seed(chat.id)

    yield* llm.hang

    yield* user(chat.id, "more")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
    }
  }),
)

it.instance("cancel records MessageAbortedError on interrupted process", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hello")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      const info = exit.value.info
      if (info.role === "assistant") {
        expect(info.error?.name).toBe("MessageAbortedError")
      }
    }
  }),
)

raceNoLLMServer.instance(
  "finalizes assistant when cancelled before processor creation completes",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Processor creation race" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      yield* prompt.cancel(chat.id)
      const firstExit = yield* Fiber.await(first)
      expect(Exit.isSuccess(firstExit)).toBe(true)

      let messages = yield* sessions.messages({ sessionID: chat.id })
      const firstInterrupted = messages.at(-1)
      expect(firstInterrupted?.info.role).toBe("assistant")
      expect(firstInterrupted?.parts).toHaveLength(0)
      if (firstInterrupted?.info.role === "assistant") {
        expect(firstInterrupted.info.finish).toBeUndefined()
        expect(firstInterrupted.info.time.completed).toBeNumber()
        expect(firstInterrupted.info.error?.name).toBe("MessageAbortedError")
      }

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })

      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      yield* prompt.cancel(chat.id)
      const secondExit = yield* Fiber.await(second)
      expect(Exit.isSuccess(secondExit)).toBe(true)

      messages = yield* sessions.messages({ sessionID: chat.id })
      const poisonMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          !message.info.finish &&
          !message.info.time.completed &&
          !message.info.error,
      )
      expect(poisonMessages).toHaveLength(0)

      const interruptedMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          message.info.time.completed &&
          message.info.error?.name === "MessageAbortedError",
      )
      expect(interruptedMessages).toHaveLength(2)

      const lastUser = messages.at(-2)
      const lastAssistant = messages.at(-1)
      expect(lastUser?.info.role).toBe("user")
      expect(lastAssistant?.info.role).toBe("assistant")
      if (lastUser?.info.role === "user" && lastAssistant?.info.role === "assistant") {
        expect(lastAssistant.info.parentID).toBe(lastUser?.info.id)
      }
    }),
  { config: cfg },
  3_000,
)

noLLMServer.instance(
  "cancel finalizes subtask tool state",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<void>()
      const registry = yield* ToolRegistry.Service
      const { agent } = yield* registry.named()
      const original = agent.execute
      agent.execute = (_args: unknown, ctx: { abort: AbortSignal }) =>
        Effect.callback<never>((_resume) => {
          ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
          if (ctx.abort.aborted) succeedVoid(aborted)
          succeedVoid(ready)
          return Effect.sync(() => succeedVoid(aborted))
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => void (agent.execute = original)))

      const { prompt, chat } = yield* boot()
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for task tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* awaitWithTimeout(Deferred.await(aborted), "timed out waiting for task tool abort", "10 seconds")

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = toolPart(taskMsg.parts)
      expect(tool?.type).toBe("tool")
      if (!tool) return

      expect(tool.state.status).not.toBe("running")
      expect(taskMsg.info.time.completed).toBeDefined()
      expect(taskMsg.info.finish).toBeDefined()
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "cancel propagates from slash command subtask to child session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      // Read regardless of status: the agent part completes as soon as the
      // delegation starts, while the child keeps running behind it.
      const sessionID =
        tool && "metadata" in tool.state
          ? (tool.state.metadata as { sessionId?: string } | undefined)?.sessionId
          : undefined
      expect(typeof sessionID).toBe("string")
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect((yield* status.get(childID)).type).toBe("idle")
    }),
  10_000,
)

it.instance(
  "cancel with queued callers resolves all cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)
      const [exitA, exitB] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(exitA)).toBe(true)
      expect(Exit.isSuccess(exitB)).toBe(true)
      if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
        expect(exitA.value.info.id).toBe(exitB.value.info.id)
      }
    }),
  { git: true },
  10_000,
)

// Queue semantics

noLLMServer.instance("concurrent loop callers get same result", () =>
  Effect.gen(function* () {
    const { prompt, run, chat } = yield* boot()
    yield* seed(chat.id, { finish: "stop" })

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })

    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
    yield* run.assertNotBusy(chat.id)
  }),
)

it.instance("concurrent loop callers all receive same error result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.fail("boom")
    yield* user(chat.id, "hello")

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })
    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
  }),
)

it.instance("prompt submitted during an active run is included in the next LLM input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.hold("first", deferredAsPromise(gate))
    yield* llm.text("second")

    const a = yield* prompt
      .prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "first" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const id = MessageID.ascending()
    const b = yield* prompt
      .prompt({
        sessionID: chat.id,
        messageID: id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "second" }],
      })
      .pipe(Effect.forkChild)

    yield* pollWithTimeout(
      sessions
        .messages({ sessionID: chat.id })
        .pipe(
          Effect.map((msgs) => (msgs.some((msg) => msg.info.role === "user" && msg.info.id === id) ? true : undefined)),
        ),
      "timed out waiting for second prompt to save",
    )

    yield* Deferred.succeed(gate, void 0)

    const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
    expect(Exit.isSuccess(ea)).toBe(true)
    expect(Exit.isSuccess(eb)).toBe(true)
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* sessions.messages({ sessionID: chat.id })
    const assistants = msgs.filter((msg) => msg.info.role === "assistant")
    expect(assistants).toHaveLength(2)
    const last = assistants.at(-1)
    if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
    expect(last.info.parentID).toBe(id)
    expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    const messages = inputs.at(-1)?.messages
    if (!Array.isArray(messages)) throw new Error("expected LLM messages")
    expect(messages.at(-1)).toEqual({ role: "user", content: "second" })
  }),
)

it.instance("assertNotBusy fails with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service
    yield* llm.hang

    const chat = yield* sessions.create({})
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

noLLMServer.instance("assertNotBusy succeeds when idle", () =>
  Effect.gen(function* () {
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service

    const chat = yield* sessions.create({})
    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)

// Shell semantics

it.instance("shell rejects with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

unixNoLLMServer(
  "shell captures stdout and stderr in completed tool output",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "printf out && printf err >&2",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("out")
      expect(tool.state.output).toContain("err")
      expect(tool.state.metadata.output).toContain("out")
      expect(tool.state.metadata.output).toContain("err")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell completes a fast command on the preferred shell",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("pwd")
      expect(tool.state.output).toContain(dir)
      expect(tool.state.metadata.output).toContain(dir)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return

        const { prompt, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "[[ 1 -eq 1 ]] && printf configured",
        })

        const tool = completedTool(result.parts)
        if (!tool) return
        expect(tool.state.output).toContain("configured")
      }),
    ),
  { config: { ...cfg, shell: "bash" } },
  30_000,
)

unixNoLLMServer(
  "shell commands can change directory after startup",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { directory: dir } = yield* TestInstance
        const { prompt, run, chat } = yield* boot()
        const parent = path.dirname(dir)
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "cd .. && pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain(parent)
        expect(tool.state.metadata.output).toContain(parent)
        yield* run.assertNotBusy(chat.id)
      }),
    ),
  { config: cfg },
)

unixNoLLMServer(
  "shell lists files from the project directory",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      yield* writeText(path.join(dir, "README.md"), "# e2e\n")

      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command ls",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("command ls")
      expect(tool.state.output).toContain("README.md")
      expect(tool.state.metadata.output).toContain("README.md")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell captures stderr from a failing command",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("not found")
      expect(tool.state.metadata.output).toContain("not found")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const fiber = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
          .pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
            const taskMsg = msgs.find((item) => item.info.role === "assistant")
            const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
            if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) return true
          }),
          "timed out waiting for running shell metadata",
        )

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    ),
  { config: cfg },
  30_000,
)

it.instance(
  "shell records non-zero exit code in completed metadata",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const exit = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: `bun -e "process.exit(7)"` })
          .pipe(Effect.exit)
        expect(Exit.isSuccess(exit)).toBe(true)

        const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
        const tool = msgs.flatMap((m) => toolPart(m.parts)).find((p) => p?.state.status === "completed")
        expect(tool).toBeDefined()
        expect((tool!.state as SessionV1.ToolStateCompleted).metadata?.exit).toBe(7)
      }),
    ),
  { config: cfg },
  30_000,
)

// bun rather than sleep for the command that has to take a moment: the shell
// behind this brings its own builtins and sleep is not among them, so on Windows
// the command failed and the test sat waiting for a shell run that was never
// going to finish. It is not a slow test there — it was a stuck one, and raising
// its budget would only have made it stuck for longer.
it.instance(
  "loop waits while shell runs and starts after shell exits",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("after-shell")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: `bun -e "await Bun.sleep(200)"` })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const exit = yield* Fiber.await(loop)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  30_000,
)

it.instance(
  "shell completion resumes queued loop callers",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("done")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: `bun -e "await Bun.sleep(200)"` })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
        expect(ea.value.info.id).toBe(eb.value.info.id)
        expect(ea.value.info.role).toBe("assistant")
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  30_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "bash",
          command: {
            probe: {
              template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
            },
          },
        }))

        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const result = yield* prompt.command({
          sessionID: chat.id,
          command: "probe",
          arguments: "",
        })

        expect(result.info.role).toBe("assistant")
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
      }),
    ),
  30_000,
)

unixNoLLMServer(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".shell-ready")

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: ": > '.shell-ready'; sleep 30" })
          .pipe(Effect.forkChild)
        yield* pollWithTimeout(
          afs.existsSafe(ready).pipe(Effect.map((exists) => (exists ? (true as const) : undefined))),
          "shell never created readiness marker",
        )

        yield* prompt.cancel(chat.id)

        const status = yield* SessionStatus.Service
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(busy)).toBe(true)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".trap-ready")

        const sh = yield* prompt
          .shell({
            sessionID: chat.id,
            agent: "build",
            // Touch marker AFTER trap installs so the test waits for the actual
            // ignore-TERM state before cancelling; otherwise SIGTERM can arrive
            // before `trap` runs and the escalation path is never exercised.
            command: `trap '' TERM; touch "${ready}"; sleep 30`,
          })
          .pipe(Effect.forkChild)

        yield* Effect.gen(function* () {
          while (!(yield* afs.existsSafe(ready))) {
            yield* Effect.sleep(Duration.millis(10))
          }
        }).pipe(Effect.timeout(Duration.seconds(5)))

        yield* prompt.cancel(chat.id)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Interrupted bash truncation",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })

      yield* llm.tool("bash", {
        command:
          'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; printf truncation-ready; sleep 30',
        timeout: 30_000,
        workdir: path.resolve(dir),
      })

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant")
          const tool = assistant ? toolPart(assistant.parts) : undefined
          if (tool?.state.status === "running" && tool.state.metadata?.output.includes("truncation-ready")) return true
        }),
        "timed out waiting for truncated shell output",
      )
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(run)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isFailure(exit)) return

      const tool = completedTool(exit.value.parts)
      if (!tool) return

      expect(tool.state.metadata.truncated).toBe(true)
      expect(typeof tool.state.metadata.outputPath).toBe("string")
      expect(tool.state.output).toMatch(/\.\.\.output truncated\.\.\./)
      expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
      expect(tool.state.output).not.toContain("Tool execution aborted")
    }),
  { git: true },
  30_000,
)

unixNoLLMServer(
  "cancel interrupts loop queued behind shell",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()

      const sh = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "sleep 30" }).pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(loop)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const tool = completedTool(exit.value.parts)
        expect(tool?.state.output).toContain("User aborted the command")
      }

      yield* Fiber.await(sh)
    }),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const a = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(a)
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

// Abort signal propagation tests for inline tool execution

function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const aborted = yield* Deferred.make<void>()
    const original = tool.execute
    tool.execute = (_args: any, ctx: any) => {
      ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
      if (ctx.abort.aborted) succeedVoid(aborted)
      succeedVoid(ready)
      return Effect.callback<never>(() => Effect.sync(() => succeedVoid(aborted)))
    }
    const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
    return { ready, aborted, restore }
  })
}

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const testFile = path.join(dir, "test.txt")
      yield* writeText(testFile, "hello world")

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

// Missing file handling

noLLMServer.instance(
  "does not fail the prompt when a file part is missing",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "does-not-exist.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "please review @does-not-exist.ts" },
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "does-not-exist.ts",
          },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")
      const hasFailure = msg.parts.some(
        (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
      )
      expect(hasFailure).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "keeps stored part order stable when file resolution is async",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "still-missing.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "still-missing.ts",
          },
          { type: "text", text: "after-file" },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")

      const stored = yield* MessageV2.get({
        sessionID: session.id,
        messageID: msg.info.id,
      })
      const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

      expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
      expect(text[1]?.includes("Read tool failed to read")).toBe(true)
      expect(text[2]).toBe("after-file")

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

// Special characters in filenames

noLLMServer.instance(
  "handles filenames with # character",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      yield* writeText(path.join(dir, "file#name.txt"), "special content\n")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
      const fileParts = parts.filter((part) => part.type === "file")

      expect(fileParts.length).toBe(1)
      expect(fileParts[0].filename).toBe("file#name.txt")
      expect(fileParts[0].url).toContain("%23")

      const decodedPath = fileURLToPath(fileParts[0].url)
      expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

      const message = yield* prompt.prompt({
        sessionID: session.id,
        parts,
        noReply: true,
      })
      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const textParts = stored.parts.filter((part) => part.type === "text")
      const hasContent = textParts.some((part) => part.text.includes("special content"))
      expect(hasContent).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { git: true, config: cfg },
)

// Regression: empty assistant turn loop

it.instance("does not loop empty assistant turns for a simple reply", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt regression" })

    yield* llm.text("packages/opencode/src/session/processor.ts")

    const result = yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Where is SessionProcessor?" }],
    })

    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance("records aborted errors when prompt is cancelled mid-stream", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt cancel regression" })

    yield* llm.hang

    const fiber = yield* prompt
      .prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "Cancel me" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(session.id)
    yield* prompt.cancel(session.id)

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
      if (exit.value.info.role === "assistant") {
        expect(exit.value.info.error?.name).toBe("MessageAbortedError")
      }
    }

    const msgs = yield* sessions.messages({ sessionID: session.id })
    const last = msgs.findLast((msg) => msg.info.role === "assistant")
    expect(last?.info.role).toBe("assistant")
    if (last?.info.role === "assistant") {
      expect(last.info.error?.name).toBe("MessageAbortedError")
    }
  }),
)

// Agent variant

noLLMServer.instance(
  "applies agent variant only when using agent model",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const other = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: { providerID: ProviderV2.ID.make("opencode"), modelID: ModelV2.ID.make("kimi-k2.5-free") },
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      if (other.info.role !== "user") throw new Error("expected user message")
      expect(other.info.model.variant).toBeUndefined()

      const match = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello again" }],
      })
      if (match.info.role !== "user") throw new Error("expected user message")
      expect(match.info.model).toEqual({
        providerID: ProviderV2.ID.make("test"),
        modelID: ModelV2.ID.make("test-model"),
        variant: "xhigh",
      })
      expect(match.info.model.variant).toBe("xhigh")

      const override = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        variant: "high",
        parts: [{ type: "text", text: "hello third" }],
      })
      if (override.info.role !== "user") throw new Error("expected user message")
      expect(override.info.model.variant).toBe("high")

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      provider: {
        ...cfg.provider,
        test: {
          ...cfg.provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { xhigh: {}, high: {} },
            },
          },
        },
      },
      agent: {
        build: {
          model: "test/test-model",
          variant: "xhigh",
        },
      },
    },
  },
)

// Agent / command resolution errors

noLLMServer.instance(
  "unknown agent throws typed error",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown agent error includes available agent names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain("build")
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown command throws typed error with available names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .command({
          sessionID: session.id,
          command: "nonexistent-command-xyz",
          arguments: "",
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
          expect(err.data.message).toContain("init")
        }
      }
    }),
  30_000,
)

// Run-end notice. A subagent reports to its parent at the end of every run —
// the first one, which the agent tool starts, and each later one, which
// agent_send starts. The sessions are built directly here with the metadata
// that AgentLifecycle.create persists, since the notice reads only that.

const allowAll = [{ permission: "*", pattern: "*", action: "allow" as const }]
const matching = (needle: string) => (hit: { body: Record<string, unknown> }) =>
  JSON.stringify(hit.body).includes(needle)

const subagent = Effect.fn("test.subagent")(function* (parentID: SessionID, opts?: { notify?: boolean }) {
  const sessions = yield* Session.Service
  return yield* sessions.create({
    parentID,
    title: "look around (@explore subagent)",
    agent: "explore",
    permission: allowAll,
    metadata: {
      [AgentManagement.METADATA_AGENT_DESCRIPTION]: "look around",
      [AgentManagement.METADATA_AGENT_NOTIFY]: opts?.notify ?? true,
    },
  })
})

const notices = Effect.fn("test.notices")(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  const messages = yield* sessions.messages({ sessionID })
  return messages.flatMap((msg) =>
    msg.parts
      .filter(
        (part): part is SessionV1.TextPart =>
          part.type === "text" && part.metadata?.kind === AgentManagement.NOTIFICATION_METADATA_KIND,
      )
      .map((part) => ({ info: msg.info, part })),
  )
})

const awaitNotices = (sessionID: SessionID, count: number) =>
  pollWithTimeout(
    Effect.gen(function* () {
      const list = yield* notices(sessionID)
      return list.length >= count ? list : undefined
    }),
    `the parent never received notice #${count}`,
  )

const delegations = Effect.fn("test.delegations")(function* () {
  const events = yield* EventV2Bridge.Service
  const seen: { sessionID: string; caller: string; status: string }[] = []
  const off = yield* events.listen((event) => {
    if (event.type === AgentEvent.Delegation.type) {
      seen.push(event.data as { sessionID: string; caller: string; status: string })
    }
    return Effect.void
  })
  return { seen, off }
})

it.instance("reports a completed run to the parent without switching its agent", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    // A parent that has not bound an agent. The notice must not fill that in
    // with the child's type: doing so adopts the subagent definition's model as
    // well and persists it.
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* user(child.id, "go")
    yield* llm.textMatch(matching("go"), "child done")
    yield* llm.textMatch(matching("Agent completed"), "ack")

    yield* prompt.loop({ sessionID: child.id })

    const [notice] = yield* awaitNotices(parent.id, 1)
    // The sender fields are what the parent's next run records as its wake
    // source (subplan agentmgmt-2-run-state §4.3); the child has no name.
    // The summary names the run it closes (I6); the TUI shows it verbatim.
    expect(notice.part.metadata).toEqual({
      kind: AgentManagement.NOTIFICATION_METADATA_KIND,
      summary: expect.stringMatching(/^Agent completed: look around \(run 1, ended \d{2}:\d{2}:\d{2}\)$/),
      sender: child.id,
      sender_agent: "explore",
    })
    expect(notice.part.synthetic).toBe(true)
    expect(notice.part.text).toMatch(
      new RegExp(
        `<agent id="${child.id}" state="completed" run="1" ended="\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}[+-]\\d{2}:\\d{2}">`,
      ),
    )
    expect(notice.part.text).toContain("child done")
    // The parent is woken on it.
    yield* awaitWithTimeout(llm.wait(2), "the parent never ran on the notice", "5 seconds")
    expect((yield* sessions.get(parent.id)).agent).not.toBe("explore")
  }),
)

// The incident this guards: a worker driven by agent_send for many rounds ran
// out of output budget on one of them and nobody told the parent. Only the
// first run used to report.
it.instance("a later run that dies of length still reports to the parent", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* user(child.id, "first task")
    yield* llm.textMatch(matching("first task"), "first done")
    yield* llm.textMatch(matching("Agent completed"), "ack")
    yield* llm.textMatch(matching("Agent failed"), "ack again")
    yield* prompt.loop({ sessionID: child.id })
    yield* awaitNotices(parent.id, 1)

    // The next run, as agent_send would start it.
    yield* user(child.id, "second task")
    yield* llm.pushMatch(matching("second task"), reply().usage({ input: 10, output: 10 }).length())
    yield* prompt.loop({ sessionID: child.id })

    const list = yield* awaitNotices(parent.id, 2)
    expect(list[1].part.metadata).toEqual({
      kind: AgentManagement.NOTIFICATION_METADATA_KIND,
      summary: expect.stringMatching(/^Agent failed: look around \(run 2, ended \d{2}:\d{2}:\d{2}\)$/),
      sender: child.id,
      sender_agent: "explore",
    })
    expect(list[1].part.text).toMatch(new RegExp(`<agent id="${child.id}" state="error" run="2" ended="`))
    expect(list[1].part.text).toContain("MessageOutputLengthError")
    yield* awaitWithTimeout(llm.wait(4), "the parent never ran on the second notice", "5 seconds")
  }),
)

it.instance("every run end reports, not only the first", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* llm.textMatch(matching("first task"), "first done")
    yield* llm.textMatch(matching("second task"), "second done")
    yield* llm.textMatch(matching("first done"), "ack")
    yield* llm.textMatch(matching("second done"), "ack again")

    yield* user(child.id, "first task")
    yield* prompt.loop({ sessionID: child.id })
    yield* awaitNotices(parent.id, 1)
    yield* user(child.id, "second task")
    yield* prompt.loop({ sessionID: child.id })

    const list = yield* awaitNotices(parent.id, 2)
    expect(list.map((item) => item.part.metadata?.summary)).toEqual([
      expect.stringMatching(/^Agent completed: look around \(run 1, ended /),
      expect.stringMatching(/^Agent completed: look around \(run 2, ended /),
    ])
    expect(list[1].part.text).toContain("second done")
    yield* awaitWithTimeout(llm.wait(4), "the parent never ran on the second notice", "5 seconds")
  }),
)

// #53 via the review round's D14: a child that stops while its OWN background
// shell is still running has not finished its work — the shell's completion
// message will wake it for another turn, so the parent must not hear "Agent
// completed" yet. Only when the shell settles does the notice go out.
it.instance("a child with a running background shell does not report until the shell settles", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* user(child.id, "start the watcher")
    // The child starts a background shell that outlives its run, then the run
    // ends with one more model turn.
    yield* llm.pushMatch(matching("start the watcher"), reply().tool("bash", {
      command: `bun -e "await Bun.sleep(1_500)"`,
      run_in_background: true,
    }).stop())
    yield* llm.textMatch(matching("Bun.sleep"), "started the watcher")

    yield* prompt.loop({ sessionID: child.id })

    // The run ended while the shell was still running: the parent hears
    // nothing yet — the shell's completion will wake the child (D14/#53).
    const before = yield* notices(parent.id)
    expect(before).toEqual([])

    // The shell settles normally: its completion notice wakes the child, that
    // run ends, and only then does the parent hear "Agent completed".
    const bg = yield* BackgroundJob.Service
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const jobs = yield* bg.list()
      const shell = jobs.find((job) => job.type === "shell" && job.metadata?.sessionId === child.id)
      if (shell && shell.status !== "running") break
      yield* Effect.sleep(50)
    }
    const [notice] = yield* awaitNotices(parent.id, 1)
    expect(notice.part.metadata?.summary).toContain("Agent completed")
    yield* awaitWithTimeout(llm.wait(3), "the parent never ran on the notice", "5 seconds")
  }),
  20_000,
)

it.instance("reads the parent's identity when it delivers, not when the child started", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({
      title: "root",
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID, variant: "default" },
      permission: allowAll,
    })
    const child = yield* subagent(parent.id)
    yield* user(child.id, "go")
    // Hold the child inside its run so the parent can switch while it is
    // still running; otherwise the notice goes out first and this proves nothing.
    const gate = yield* Deferred.make<void>()
    yield* llm.pushMatch(matching("go"), reply().wait(deferredAsPromise(gate)).text("child done").stop())
    yield* llm.textMatch(matching("Agent completed"), "ack")

    const run = yield* prompt.loop({ sessionID: child.id }).pipe(Effect.forkChild)
    yield* awaitWithTimeout(llm.wait(1), "the child never called the model", "5 seconds")
    yield* sessions.setAgentModel({
      sessionID: parent.id,
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID, variant: "turbo" },
      time: Date.now(),
    })
    yield* Deferred.succeed(gate, undefined)
    yield* Fiber.join(run)

    const [notice] = yield* awaitNotices(parent.id, 1)
    expect(notice.info.role).toBe("user")
    if (notice.info.role === "user") expect(notice.info.model.variant).toBe("turbo")
    yield* awaitWithTimeout(llm.wait(2), "the parent never ran on the notice", "5 seconds")
  }),
)

it.instance("a cancelled run says nothing to the parent but settles the ledger", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    const { seen, off } = yield* delegations()
    yield* user(child.id, "go")
    yield* llm.hang

    const run = yield* prompt.loop({ sessionID: child.id }).pipe(Effect.forkChild)
    yield* awaitWithTimeout(llm.wait(1), "the child never called the model", "5 seconds")
    yield* prompt.cancel(child.id)
    yield* Fiber.await(run)

    yield* pollWithTimeout(
      Effect.sync(() => (seen.some((event) => event.status === "settled") ? true : undefined)),
      "the delegation never settled",
    )
    yield* off
    expect(seen).toEqual([{ sessionID: child.id, caller: parent.id, status: "settled" }])
    expect(yield* notices(parent.id)).toEqual([])
    expect(yield* llm.hits).toHaveLength(1)
    // The record still closes: a cancelled run is a stopped one.
    expect(yield* record(child.id)).toMatchObject({ number: 1, outcome: "stopped" })
  }),
)

// A command subtask's child, and any session from before the flag existed: the
// creator waits on the job itself, and a notice on top would be a second message.
it.instance("a child without the notify flag reports nothing", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id, { notify: false })
    const { seen, off } = yield* delegations()
    yield* user(child.id, "go")
    yield* llm.textMatch(matching("go"), "child done")

    yield* prompt.loop({ sessionID: child.id })
    // Long enough for a notice that was going to be written to have been.
    yield* Effect.sleep("200 millis")
    yield* off

    expect(yield* notices(parent.id)).toEqual([])
    expect(seen).toEqual([])
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

// Message landing inside the run's last iteration: the runner re-arms and the
// child keeps going, so the parent hears once, when it actually stops.
it.instance("says nothing when the child is about to run again", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const status = yield* SessionStatus.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* user(child.id, "first task")
    // Same shape as the #32 test: an in-iteration break so the loop exits
    // without re-reading, and the injected message lands in that window.
    const release = defer<void>()
    yield* llm.pushMatch(matching("first task"), reply().wait(release.promise).text("partial").contentFilter().item())
    yield* llm.textMatch(matching("injected"), "second done")
    yield* llm.textMatch(matching("Agent"), "ack")

    const run = yield* prompt.loop({ sessionID: child.id }).pipe(Effect.forkChild)
    yield* awaitWithTimeout(llm.wait(1), "the child never called the model", "5 seconds")
    yield* user(child.id, "injected while finishing")
    release.resolve()
    yield* awaitWithTimeout(Fiber.await(run), "first run never finished", "10 seconds")
    yield* pollWithTimeout(
      Effect.gen(function* () {
        const s = yield* status.get(child.id)
        return s.type === "idle" ? (true as const) : undefined
      }),
      "the child never went idle",
      "10 seconds",
    )

    const list = yield* awaitNotices(parent.id, 1)
    expect(list.map((item) => item.part.metadata?.summary)).toEqual([
      expect.stringMatching(/^Agent completed: look around \(run 1, ended /),
    ])
    expect(list[0].part.text).toContain("second done")
    yield* awaitWithTimeout(llm.wait(3), "the parent never ran on the notice", "5 seconds")
    // Still one: the first run's end was not reported on its own.
    expect(yield* notices(parent.id)).toHaveLength(1)
    // And one run in the record: the re-arm continued it (I5).
    const recorded = yield* record(child.id)
    expect(recorded).toMatchObject({ number: 1, outcome: "completed" })
    expect(recorded?.previous).toBeUndefined()
  }),
)

// A stop with one of the child's own agents still running is not a stop: that
// agent reports to the child and wakes it. The parent hears once the subtree
// is quiet.
it.instance("waits for the child's own agents before reporting", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    const grandchild = yield* sessions.create({ parentID: child.id, title: "grandchild" })
    const { seen, off } = yield* delegations()
    yield* status.set(grandchild.id, { type: "busy" })
    yield* user(child.id, "go")
    yield* llm.textMatch(matching("go"), "child done")
    yield* llm.textMatch(matching("grandchild reported"), "child done again")
    yield* llm.textMatch(matching("Agent completed"), "ack")

    yield* prompt.loop({ sessionID: child.id })
    yield* Effect.sleep("200 millis")
    expect(yield* notices(parent.id)).toEqual([])
    expect(seen).toEqual([])

    // The grandchild finishes and its report wakes the child, as it would.
    yield* status.set(grandchild.id, { type: "idle" })
    yield* user(child.id, "grandchild reported")
    yield* prompt.loop({ sessionID: child.id })

    const list = yield* awaitNotices(parent.id, 1)
    expect(list[0].part.text).toContain("child done again")
    // Settled only once the parent has read it, so wait for that, not for the
    // parent's request alone.
    yield* pollWithTimeout(
      Effect.sync(() => (seen.some((event) => event.status === "settled") ? true : undefined)),
      "the delegation never settled",
    )
    yield* off
    expect(seen).toEqual([{ sessionID: child.id, caller: parent.id, status: "settled" }])
  }),
)

// ---------------------------------------------------------------------------
// The run record (subplan agentmgmt-2-run-state §5.2.2, §5.2.5): a subagent's
// session carries its current run and the end of the one before it.
// ---------------------------------------------------------------------------

const record = Effect.fn("test.record")(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  return AgentRun.read((yield* sessions.get(sessionID)).metadata)
})

// A request whose last user message is exactly this text. Children run
// concurrently below, and a token anywhere in the body would also match the
// parent's request carrying the child's report.
const lastUserIs = (text: string) => (hit: { body: Record<string, unknown> }) => {
  const last = Array.isArray(hit.body.messages) ? hit.body.messages.at(-1) : undefined
  return last?.role === "user" && last.content === text
}

it.instance("records a subagent's first run: number 1, woken by the parent, closed as completed", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({
      title: "root",
      agent: "build",
      permission: allowAll,
      metadata: { [AgentManagement.METADATA_AGENT_NAME]: "lead" },
    })
    const child = yield* subagent(parent.id)
    const before = Date.now()
    yield* user(child.id, "task-one")
    yield* llm.pushMatch(lastUserIs("task-one"), reply().text("one done").stop())

    yield* prompt.loop({ sessionID: child.id })

    const run = yield* record(child.id)
    expect(run).toMatchObject({
      number: 1,
      woken_by: { kind: "agent", session: parent.id, name: "lead", agent: "build" },
      outcome: "completed",
    })
    expect(run?.started_at).toBeGreaterThanOrEqual(before)
    expect(run?.ended_at).toBeGreaterThanOrEqual(run?.started_at ?? Infinity)
    expect(run?.previous).toBeUndefined()
    yield* awaitNotices(parent.id, 1)
    yield* waitForIdle(parent.id)
  }),
)

it.instance("an agent's message wakes the next run with that agent as its source and the last run as previous", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    const peer = SessionID.make("ses_peer_000000000000000000")
    yield* user(child.id, "task-one")
    yield* llm.pushMatch(lastUserIs("task-one"), reply().text("one done").stop())
    yield* prompt.loop({ sessionID: child.id })
    const first = yield* record(child.id)
    yield* awaitNotices(parent.id, 1)
    yield* waitForIdle(parent.id)

    // As agent_send delivers it: the marker and the sender in metadata.
    yield* user(child.id, "task-two", {
      kind: AgentManagement.AGENT_MESSAGE_METADATA_KIND,
      sender: peer,
      sender_name: "cw-1",
      sender_agent: "explore",
    })
    yield* llm.pushMatch(lastUserIs("task-two"), reply().text("two done").stop())
    yield* prompt.loop({ sessionID: child.id })

    const run = yield* record(child.id)
    expect(run).toMatchObject({
      number: 2,
      woken_by: { kind: "agent", session: peer, name: "cw-1", agent: "explore" },
      outcome: "completed",
      previous: { number: 1, ended_at: first?.ended_at, outcome: "completed" },
    })
    yield* awaitNotices(parent.id, 2)
    yield* waitForIdle(parent.id)
  }),
)

// Decision §6, point 2: a report from one of the child's own agents names that
// agent as the wake source, not the system.
it.instance("a report from its own agent wakes the child with that agent as the source", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    const grandchild = yield* subagent(child.id)
    yield* user(child.id, "child-task")
    yield* llm.pushMatch(lastUserIs("child-task"), reply().text("child done").stop())
    yield* prompt.loop({ sessionID: child.id })
    yield* awaitNotices(parent.id, 1)
    yield* waitForIdle(parent.id)

    yield* user(grandchild.id, "gc-task")
    yield* llm.pushMatch(lastUserIs("gc-task"), reply().text("gc done").stop())
    yield* prompt.loop({ sessionID: grandchild.id })
    // The grandchild's report wakes the child, whose run ends and reports to
    // the parent in turn.
    yield* awaitNotices(child.id, 1)
    yield* awaitNotices(parent.id, 2)
    yield* waitForIdle(parent.id)

    expect(yield* record(child.id)).toMatchObject({
      number: 2,
      woken_by: { kind: "agent", session: grandchild.id, agent: "explore" },
      outcome: "completed",
      previous: { number: 1, outcome: "completed" },
    })
  }),
)

it.instance("the TUI's agent-message route is a user wake, a plain prompt is the system", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* user(child.id, "task-one")
    yield* llm.pushMatch(lastUserIs("task-one"), reply().text("one done").stop())
    yield* prompt.loop({ sessionID: child.id })
    yield* awaitNotices(parent.id, 1)
    yield* waitForIdle(parent.id)

    yield* user(child.id, "from-the-tui", { kind: AgentManagement.USER_MESSAGE_METADATA_KIND })
    yield* llm.pushMatch(lastUserIs("from-the-tui"), reply().text("two done").stop())
    yield* prompt.loop({ sessionID: child.id })
    expect(yield* record(child.id)).toMatchObject({ number: 2, woken_by: { kind: "user" } })
    yield* awaitNotices(parent.id, 2)
    yield* waitForIdle(parent.id)

    yield* user(child.id, "plain-prompt")
    yield* llm.pushMatch(lastUserIs("plain-prompt"), reply().text("three done").stop())
    yield* prompt.loop({ sessionID: child.id })
    expect(yield* record(child.id)).toMatchObject({ number: 3, woken_by: { kind: "system" } })
    yield* awaitNotices(parent.id, 3)
    yield* waitForIdle(parent.id)
  }),
)

// I5: an open record at a fresh start is a leftover — the process died or the
// end write failed. It is closed as lost and the new run takes the next number.
it.instance("a leftover open record is closed as lost and the next run takes the next number", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* sessions.setMetadata({
      sessionID: child.id,
      metadata: {
        ...child.metadata,
        [AgentManagement.METADATA_AGENT_RUN]: { number: 3, started_at: 1_000, woken_by: { kind: "system" } },
      },
    })
    const before = Date.now()
    yield* user(child.id, "task-four")
    yield* llm.pushMatch(lastUserIs("task-four"), reply().text("four done").stop())

    yield* prompt.loop({ sessionID: child.id })

    const run = yield* record(child.id)
    expect(run).toMatchObject({ number: 4, outcome: "completed", previous: { number: 3, outcome: "lost" } })
    expect(run?.previous?.ended_at).toBeGreaterThanOrEqual(before)
    yield* awaitNotices(parent.id, 1)
    yield* waitForIdle(parent.id)
  }),
)

// A run closes only the record it owns (I5). A cancel sets the runner idle
// before the old fiber has wound down, so the next run can open — closing
// this one as lost — while this one's onExit is still to come; that onExit
// must leave the new record alone. Reproduced here by writing the next run's
// record as it would stand, then cancelling.
it.instance("a cancelled run's wind-down leaves the next run's record alone", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* user(child.id, "hang-task")
    yield* llm.pushMatch(lastUserIs("hang-task"), reply().hang())
    const fiber = yield* prompt.loop({ sessionID: child.id }).pipe(Effect.forkChild)
    yield* pollWithTimeout(
      llm.hits.pipe(Effect.map((hits) => (hits.some(lastUserIs("hang-task")) ? true : undefined))),
      "the request never arrived",
      "10 seconds",
    )
    expect(yield* record(child.id)).toMatchObject({ number: 1 })

    const now = Date.now()
    const current = yield* sessions.get(child.id)
    yield* sessions.setMetadata({
      sessionID: child.id,
      metadata: {
        ...current.metadata,
        [AgentManagement.METADATA_AGENT_RUN]: {
          number: 2,
          started_at: now,
          woken_by: { kind: "system" },
          previous: { number: 1, ended_at: now, outcome: "lost" },
        },
      },
    })
    yield* prompt.cancel(child.id)
    yield* Fiber.await(fiber)

    const after = yield* record(child.id)
    expect(after).toMatchObject({ number: 2, previous: { number: 1, outcome: "lost" } })
    expect(after?.ended_at).toBeUndefined()
    yield* Effect.sleep("200 millis")
    expect(yield* notices(parent.id)).toEqual([])
  }),
)

// The other side of ownership: a run whose open write failed owns no record,
// so a leftover it did not open stays as it is and its report names no run;
// the next run then closes the leftover as lost.
withFailingMetadata.instance("a run whose open write failed claims no leftover and reports no run number", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* sessions.setMetadata({
      sessionID: child.id,
      metadata: {
        ...child.metadata,
        [AgentManagement.METADATA_AGENT_RUN]: { number: 7, started_at: 1_000, woken_by: { kind: "system" } },
      },
    })
    metadataFailure.pendingStart.add(child.id)
    yield* user(child.id, "task-a")
    yield* llm.pushMatch(lastUserIs("task-a"), reply().text("a done").stop())
    yield* prompt.loop({ sessionID: child.id })

    const untouched = yield* record(child.id)
    expect(untouched).toMatchObject({ number: 7, started_at: 1_000 })
    expect(untouched?.ended_at).toBeUndefined()
    const [first] = yield* awaitNotices(parent.id, 1)
    expect(first.part.text).not.toContain(' run="')
    expect(String(first.part.metadata?.summary)).toBe("Agent completed: look around")
    yield* waitForIdle(parent.id)

    yield* user(child.id, "task-b")
    yield* llm.pushMatch(lastUserIs("task-b"), reply().text("b done").stop())
    yield* prompt.loop({ sessionID: child.id })
    expect(yield* record(child.id)).toMatchObject({
      number: 8,
      outcome: "completed",
      previous: { number: 7, outcome: "lost" },
    })
    const list = yield* awaitNotices(parent.id, 2)
    expect(list[1].part.text).toContain(`<agent id="${child.id}" state="completed" run="8" ended="`)
    yield* waitForIdle(parent.id)
  }),
)

// The same run re-armed (the second external review, R1): its first execution
// opened nothing, so the re-arm owns nothing either, and the leftover it was
// started over is not its to continue. The record stays as it was, the report
// names no run, and the next run closes the leftover as lost.
withFailingMetadata.instance("a re-arm after a failed open write claims no leftover either", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* sessions.setMetadata({
      sessionID: child.id,
      metadata: {
        ...child.metadata,
        [AgentManagement.METADATA_AGENT_RUN]: { number: 7, started_at: 1_000, woken_by: { kind: "system" } },
      },
    })
    metadataFailure.pendingStart.add(child.id)
    yield* user(child.id, "task-a")
    const gate = defer<void>()
    yield* llm.pushMatch(lastUserIs("task-a"), reply().wait(gate.promise).text("partial").contentFilter())
    yield* llm.pushMatch(lastUserIs("task-a late"), reply().text("late done").stop())
    const fiber = yield* prompt.loop({ sessionID: child.id }).pipe(Effect.forkChild)
    yield* pollWithTimeout(
      llm.hits.pipe(Effect.map((hits) => (hits.some(lastUserIs("task-a")) ? true : undefined))),
      "the request never arrived",
      "10 seconds",
    )
    yield* user(child.id, "task-a late")
    gate.resolve()
    yield* Fiber.await(fiber)
    yield* waitForIdle(child.id)

    const untouched = yield* record(child.id)
    expect(untouched).toMatchObject({ number: 7, started_at: 1_000 })
    expect(untouched?.ended_at).toBeUndefined()
    const [first] = yield* awaitNotices(parent.id, 1)
    expect(first.part.text).not.toContain(' run="')
    expect(first.part.text).toContain("late done")
    yield* waitForIdle(parent.id)

    yield* user(child.id, "task-b")
    yield* llm.pushMatch(lastUserIs("task-b"), reply().text("b done").stop())
    yield* prompt.loop({ sessionID: child.id })
    expect(yield* record(child.id)).toMatchObject({
      number: 8,
      outcome: "completed",
      previous: { number: 7, outcome: "lost" },
    })
    yield* awaitNotices(parent.id, 2)
    yield* waitForIdle(parent.id)
  }),
)

// Decision §6, point 16: a message landing between onExit's read of the re-arm
// predicate and the runner's own. The record closes run 1 and run 1 reports;
// the runner re-arms the same work over a closed record, which is run 2, and
// run 2 reports. The listener fires inside the publish of the closing patch,
// which is exactly that window.
it.instance("a message landing in the continuation window starts the next run, and both report", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const events = yield* EventV2Bridge.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    let landed = false
    const off = yield* events.listen((event) => {
      if (landed || event.type !== Session.Event.Updated.type) return Effect.void
      const data = event.data as { sessionID: string; info: Session.Info }
      if (data.sessionID !== child.id || AgentRun.read(data.info.metadata)?.ended_at === undefined) return Effect.void
      landed = true
      return user(child.id, "landed-late").pipe(Effect.provideService(Session.Service, sessions), Effect.asVoid)
    })
    yield* user(child.id, "first-task")
    yield* llm.pushMatch(lastUserIs("first-task"), reply().text("first done").stop())
    yield* llm.pushMatch(lastUserIs("landed-late"), reply().text("late done").stop())

    yield* prompt.loop({ sessionID: child.id })

    const list = yield* awaitNotices(parent.id, 2)
    yield* off
    expect(list[0].part.text).toContain("first done")
    expect(list[1].part.text).toContain("late done")
    expect(yield* record(child.id)).toMatchObject({
      number: 2,
      woken_by: { kind: "system" },
      outcome: "completed",
      previous: { number: 1, outcome: "completed" },
    })
    yield* waitForIdle(parent.id)
  }),
)

// T3: random runs of several subagents at once, checked against the record's
// definition (INV-5, INV-13). Each child runs a random sequence. A run is woken
// by the parent (its first), by an agent's message, by the TUI's route or by a
// plain prompt; ends completed, failed (a truncated answer) or stopped
// (cancelled while the model hangs); and may be one of: a message landing
// mid-run, read in the same run; a message landing as the last iteration ends,
// which re-arms the same run; a message landing in the continuation window,
// which closes this run and starts the next; an end write that fails, leaving
// the record open for the next run to close as lost. Some runs start over a
// leftover open record. Children run concurrently; each child's runs are
// sequential. Whenever a record opens, the session is already busy.
withFailingMetadata.instance(
  "run records over random concurrent runs match the definition (T3)",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service
      type Wake = "parent" | "agent" | "user" | "system"
      type Outcome = "completed" | "failed" | "stopped"
      type Late = "none" | "steer" | "rearm" | "window"
      type Write = "ok" | "endfail" | "startfail"
      for (let n = 0; n < 8; n++) {
        const next = rng(9300 + n)
        const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!
        const plans = [0, 1].map((index) =>
          Array.from({ length: 2 + Math.floor(next() * 3) }, (_, r) => {
            const outcome: Outcome = pick(["completed", "completed", "completed", "failed", "stopped"])
            // Two dimensions drawn apart, so any late message meets any write
            // failure — a re-arm after a failed open among them. What cannot
            // happen is left out: a late message needs a run that answers; a
            // continuation window needs the close to land, since the window
            // is its publish; a handoff — the next run opening while this one
            // is being cancelled — needs a stop and a run that opened.
            const late: Late = outcome === "completed" ? pick(["none", "none", "steer", "rearm", "window"]) : "none"
            const write: Write = late === "window" ? "ok" : pick(["ok", "ok", "ok", "endfail", "startfail"])
            return {
              token: `t${n}-${index}-${r}`,
              wake: (r === 0 ? "parent" : pick(["agent", "user", "system"])) as Wake,
              leftover: r > 0 && next() < 0.2,
              outcome,
              late,
              write,
              handoff: outcome === "stopped" && write === "ok" && next() < 0.4,
            }
          }),
        )
        const parent = yield* sessions.create({ title: `root ${n}`, agent: "build", permission: allowAll })
        const children = yield* Effect.forEach(plans, () => subagent(parent.id))
        const peer = SessionID.make("ses_peer_000000000000000000")

        const opened: string[] = []
        const seen = new Map<string, number>()
        // Continuation windows waiting to happen: when this child's record
        // closes at this number, a message lands inside that very publish.
        const windows = new Map<string, { number: number; token: string }>()
        const off = yield* events.listen((event) => {
          if (event.type !== Session.Event.Updated.type) return Effect.void
          const data = event.data as { sessionID: string; info: Session.Info }
          const run = AgentRun.read(data.info.metadata)
          if (!run) return Effect.void
          if (run.ended_at !== undefined) {
            const pending = windows.get(data.sessionID)
            if (!pending || pending.number !== run.number) return Effect.void
            windows.delete(data.sessionID)
            return user(SessionID.make(data.sessionID), `${pending.token} window`).pipe(
              Effect.provideService(Session.Service, sessions),
              Effect.asVoid,
            )
          }
          if (seen.get(data.sessionID) === run.number) return Effect.void
          seen.set(data.sessionID, run.number)
          return status.get(SessionID.make(data.sessionID)).pipe(
            Effect.map((current) => {
              opened.push(current.type)
            }),
          )
        })

        // INV-6: the run numbers the reports carry, per child, as the runs end.
        const reported = new Map<string, number[]>()
        const drive = Effect.fn("test.drive")(function* (child: Session.Info, index: number) {
          let number = 0
          let last: { number: number; outcome: string } | undefined
          const expectReport = (run: number) => reported.set(child.id, [...(reported.get(child.id) ?? []), run])
          for (const run of plans[index]!) {
            const label = `seed ${9300 + n} ${run.token} ${run.wake} ${run.outcome} ${run.late}/${run.write}${run.handoff ? " handoff" : ""}${run.leftover ? " leftover" : ""}`
            if (run.leftover) {
              // As a crash leaves it: open, one past the last number.
              const current = yield* sessions.get(child.id)
              seen.set(child.id, number + 1)
              yield* sessions.setMetadata({
                sessionID: child.id,
                metadata: {
                  ...current.metadata,
                  [AgentManagement.METADATA_AGENT_RUN]: {
                    number: number + 1,
                    started_at: 1_000,
                    woken_by: { kind: "system" },
                  },
                },
              })
              last = { number: number + 1, outcome: "lost" }
              number += 1
            }
            const metadata =
              run.wake === "agent"
                ? { kind: AgentManagement.AGENT_MESSAGE_METADATA_KIND, sender: peer, sender_name: `peer ${index}` }
                : run.wake === "user"
                  ? { kind: AgentManagement.USER_MESSAGE_METADATA_KIND }
                  : undefined
            yield* user(child.id, run.token, metadata)
            const gate = defer<void>()
            const held = run.late === "steer" || run.late === "rearm" ? reply().wait(gate.promise) : reply()
            if (run.late === "rearm") yield* llm.pushMatch(lastUserIs(run.token), held.text("partial").contentFilter())
            else if (run.outcome === "completed")
              yield* llm.pushMatch(lastUserIs(run.token), held.text(`done ${run.token}`).stop())
            else if (run.outcome === "failed")
              yield* llm.pushMatch(lastUserIs(run.token), held.text("cut").usage({ input: 10, output: 10 }).length())
            else yield* llm.pushMatch(lastUserIs(run.token), reply().hang())
            if (run.late === "steer" || run.late === "rearm")
              yield* llm.pushMatch(lastUserIs(`${run.token} late`), reply().text(`late ${run.token}`).stop())
            if (run.late === "window") {
              windows.set(child.id, { number: number + 1, token: run.token })
              yield* llm.pushMatch(lastUserIs(`${run.token} window`), reply().text(`window ${run.token}`).stop())
            }
            if (run.write === "endfail") metadataFailure.pending.add(child.id)
            if (run.write === "startfail") metadataFailure.pendingStart.add(child.id)
            const before = yield* record(child.id)

            const fiber = yield* prompt.loop({ sessionID: child.id }).pipe(Effect.forkChild)
            if (run.late === "steer" || run.late === "rearm" || run.outcome === "stopped") {
              yield* pollWithTimeout(
                llm.hits.pipe(Effect.map((hits) => (hits.some(lastUserIs(run.token)) ? true : undefined))),
                `${label}: the request never arrived`,
                "20 seconds",
              )
            }
            if (run.late === "steer" || run.late === "rearm") {
              yield* user(child.id, `${run.token} late`)
              gate.resolve()
            }
            if (run.handoff) {
              // As the next run leaves it when it opens while this one is
              // still being cancelled: this run closed as lost, its own open.
              const current = yield* sessions.get(child.id)
              seen.set(child.id, number + 2)
              yield* sessions.setMetadata({
                sessionID: child.id,
                metadata: {
                  ...current.metadata,
                  [AgentManagement.METADATA_AGENT_RUN]: {
                    number: number + 2,
                    started_at: Date.now(),
                    woken_by: { kind: "system" },
                    previous: { number: number + 1, ended_at: Date.now(), outcome: "lost" },
                  },
                },
              })
            }
            if (run.outcome === "stopped") yield* prompt.cancel(child.id)
            yield* awaitWithTimeout(Fiber.await(fiber), `${label}: the run never finished`, "30 seconds")
            // Either late message re-arms the runner, which keeps the child
            // busy across it; the loop call returned at the first exit.
            if (run.late === "rearm" || run.late === "window") yield* waitForIdle(child.id)

            const current = yield* record(child.id)
            if (run.write === "startfail") {
              // Nothing opened, so nothing owned — on a re-arm too, which
              // claims neither a leftover nor a closed record: the record is
              // as it was, and the report, if any, names no run.
              expect(current, label).toEqual(before)
              expect(metadataFailure.pendingStart.has(child.id), label).toBe(false)
              if (run.outcome !== "stopped") expectReport(0)
              continue
            }
            number += 1
            // Record 1 is the parent's by definition (§4.2): the creating
            // prompt carries no marker. When the true first run's open write
            // failed, the next run is record 1 and reads as the parent's too.
            const wake =
              number === 1 || run.wake === "parent"
                ? { kind: "agent", session: parent.id, agent: "build" }
                : run.wake === "agent"
                  ? { kind: "agent", session: peer, name: `peer ${index}` }
                  : { kind: run.wake }
            if (run.handoff) {
              // The cancelled run's wind-down left the next run's record alone.
              expect(current, label).toMatchObject({ number: number + 1, previous: { number, outcome: "lost" } })
              expect(current?.ended_at, label).toBeUndefined()
              number += 1
              last = { number, outcome: "lost" }
              continue
            }
            if (run.late === "window") {
              expect(current, label).toMatchObject({
                number: number + 1,
                woken_by: { kind: "system" },
                outcome: "completed",
                previous: { number, outcome: "completed" },
              })
              expectReport(number)
              expectReport(number + 1)
              number += 1
              last = { number, outcome: "completed" }
              continue
            }
            if (run.write === "endfail") {
              expect(current, label).toMatchObject({ number, woken_by: wake, ...(last ? { previous: last } : {}) })
              expect(current?.ended_at, label).toBeUndefined()
              expect(metadataFailure.pending.has(child.id), label).toBe(false)
              // The end write failed, so the report of this run, if any, names
              // no run.
              if (run.outcome !== "stopped") expectReport(0)
              last = { number, outcome: "lost" }
              continue
            }
            if (run.outcome !== "stopped") expectReport(number)
            expect(current, label).toMatchObject({
              number,
              outcome: run.outcome,
              woken_by: wake,
              ...(last ? { previous: last } : {}),
            })
            if (!last) expect(current?.previous, label).toBeUndefined()
            expect(current?.ended_at, label).toBeGreaterThanOrEqual(current?.started_at ?? Infinity)
            last = { number, outcome: run.outcome }
          }
        })
        yield* Effect.all(
          children.map((child, index) => drive(child, index)),
          { concurrency: "unbounded", discard: true },
        )

        // One report per completed or failed run, none for a stopped one; a
        // continuation window is two runs and two reports.
        const reports = plans
          .flat()
          .reduce((sum, run) => sum + (run.outcome === "stopped" ? 0 : run.late === "window" ? 2 : 1), 0)
        const opens = plans
          .flat()
          .reduce((sum, run) => sum + (run.late === "window" ? 2 : run.write === "startfail" ? 0 : 1), 0)
        const list = yield* awaitNotices(parent.id, reports)
        yield* waitForIdle(parent.id)
        expect(yield* notices(parent.id), `seed ${9300 + n}`).toHaveLength(reports)
        // Each report names the run it closed, in order, once; a report of a
        // run whose end write failed names none (0 here).
        for (const child of children) {
          const runs = list
            .filter((item) => item.part.text.includes(`<agent id="${child.id}"`))
            .map((item) => Number(/ run="(\d+)"/.exec(item.part.text)?.[1] ?? 0))
          expect(runs, `seed ${9300 + n} ${child.id}`).toEqual(reported.get(child.id) ?? [])
          const named = runs.filter((run) => run > 0)
          expect(new Set(named).size, `seed ${9300 + n} ${child.id}`).toBe(named.length)
        }
        expect(opened, `seed ${9300 + n}: a record opened on an idle session`).toEqual(opened.map(() => "busy"))
        expect(opened.length, `seed ${9300 + n}`).toBe(opens)
        expect(windows.size, `seed ${9300 + n}`).toBe(0)
        yield* off
        yield* llm.reset
      }
    }),
  300_000,
)

// ---------------------------------------------------------------------------
// The subagent view (subplan agentmgmt-2-run-state §4.5, §5.3.2): the end of
// every step shows the parent the clock, who is running and who finished
// lately — built each step and never stored.
// ---------------------------------------------------------------------------

const lastUserContent = (body: Record<string, unknown>) => {
  const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
  return last?.role === "user" && typeof last.content === "string" ? last.content : undefined
}

it.instance("each step ends with the clock and the subagent view, and the history stays identical (INV-8)", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const running = yield* subagent(parent.id)
    const finished = yield* subagent(parent.id)
    const now = Date.now()
    yield* sessions.setMetadata({
      sessionID: running.id,
      metadata: {
        ...running.metadata,
        [AgentManagement.METADATA_AGENT_NAME]: "cw-1",
        [AgentManagement.METADATA_AGENT_RUN]: {
          number: 2,
          started_at: now - 30_000,
          woken_by: { kind: "agent", session: parent.id },
          previous: { number: 1, ended_at: now - 60_000, outcome: "completed" },
        },
      },
    })
    yield* status.set(running.id, { type: "busy" })
    yield* sessions.setMetadata({
      sessionID: finished.id,
      metadata: {
        ...finished.metadata,
        [AgentManagement.METADATA_AGENT_RUN]: {
          number: 1,
          started_at: now - 120_000,
          woken_by: { kind: "system" },
          ended_at: now - 90_000,
          outcome: "failed",
        },
      },
    })
    yield* user(parent.id, "check on them")
    // The same call twice: the third request carries the repeat section too,
    // after the view.
    yield* llm.tool("glob", { pattern: "*.nothing-view" })
    yield* llm.tool("glob", { pattern: "*.nothing-view" })
    yield* llm.text("all good")

    yield* prompt.loop({ sessionID: parent.id })

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(3)
    for (const [index, body] of inputs.entries()) {
      const tail = lastUserContent(body)
      expect(tail, `request ${index + 1}`).toMatch(/^Now: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\.\n\n/)
      expect(tail).toContain("Your subagents: 2 direct, 1 running, 1 idle.")
      expect(tail).toContain(
        `  ${running.id}  cw-1  run 2 since ${AgentRun.formatClock(now - 30_000)} (your message), last step `,
      )
      expect(tail).toContain(`; run 1 ended ${AgentRun.formatClock(now - 60_000)} (completed)`)
      expect(tail).toContain("Finished in the last 10 minutes, now idle:")
      expect(tail).toContain(`  ${finished.id}  run 1 ended ${AgentRun.formatClock(now - 90_000)} (failed)`)
    }
    const third = lastUserContent(inputs[2]!)!
    expect(third.indexOf("Your subagents:")).toBeLessThan(third.indexOf("Your last step repeated the tool calls"))
    expect(third.endsWith("the results were identical too: 1 time in a row.")).toBe(true)
    // Each request is the one before plus the step, byte for byte, with each
    // tail outside the history.
    const histories = inputs.map((body) =>
      Array.isArray(body.messages) ? body.messages.slice(0, -1).map((message) => JSON.stringify(message)) : [],
    )
    for (const index of [1, 2]) {
      expect(histories[index]!.slice(0, histories[index - 1]!.length), `request ${index + 1}`).toEqual(
        histories[index - 1]!,
      )
      expect(histories[index]!.length).toBeGreaterThan(histories[index - 1]!.length)
    }
    const stored = JSON.stringify(yield* sessions.messages({ sessionID: parent.id }))
    expect(stored).not.toContain("Your subagents")
    expect(stored).not.toContain("Now: ")
  }),
)

it.instance("expired subagent details disappear but zero running survives expiry and a later resume", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const t0 = Date.now()
    setSystemTime(t0)
    yield* Effect.addFinalizer(() => Effect.sync(() => setSystemTime()))
    const parent = yield* sessions.create({ title: "expired view", permission: allowAll })
    const children = yield* Effect.forEach(Array.from({ length: 4 }), () =>
      sessions.create({
        parentID: parent.id,
        metadata: {
          agentRun: {
            number: 1,
            started_at: t0 - 120_000,
            ended_at: t0 - 60_000,
            outcome: "completed",
            woken_by: { kind: "system" },
          },
        },
      }),
    )
    yield* user(parent.id, "continue working")
    const first = defer<void>()
    const second = defer<void>()
    const third = defer<void>()
    yield* llm.push(reply().wait(first.promise).tool("glob", { pattern: "*.expired-tail" }).stop())
    yield* llm.push(reply().wait(second.promise).tool("glob", { pattern: "*.expired-tail" }).stop())
    yield* llm.push(reply().wait(third.promise).tool("glob", { pattern: "*.other-tail" }).stop())
    yield* llm.text("done")

    const run = yield* prompt.loop({ sessionID: parent.id }).pipe(Effect.forkChild)
    yield* awaitWithTimeout(llm.wait(1), "initial view missing", "10 seconds")
    setSystemTime(t0 + 11 * 60_000)
    first.resolve()
    yield* awaitWithTimeout(llm.wait(2), "expired view never sent", "10 seconds")
    second.resolve()
    yield* awaitWithTimeout(llm.wait(3), "repeat view never sent", "10 seconds")
    yield* sessions.setMetadata({
      sessionID: children[0]!.id,
      metadata: { agentRun: { number: 2, started_at: Date.now(), woken_by: { kind: "system" } } },
    })
    yield* status.set(children[0]!.id, { type: "busy" })
    third.resolve()
    yield* awaitWithTimeout(Fiber.await(run), "view regression never finished", "10 seconds")

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(4)
    expect(lastUserContent(inputs[0]!)).toContain("Your subagents: 4 direct, 0 running, 4 idle.")
    expect(lastUserContent(inputs[1]!)).toBe(
      `Now: ${AgentRun.formatInstant(t0 + 11 * 60_000)}.\n\nYour subagents: 0 running.`,
    )
    expect(lastUserContent(inputs[2]!)).toContain("Your last step repeated the tool calls")
    expect(lastUserContent(inputs[2]!)).toContain("Your subagents: 0 running.")
    expect(lastUserContent(inputs[2]!)).toStartWith("Now: ")
    for (const child of children) {
      expect(lastUserContent(inputs[1]!)).not.toContain(child.id)
      expect(lastUserContent(inputs[2]!)).not.toContain(child.id)
    }
    expect(lastUserContent(inputs[3]!)).toContain("Your subagents: 1 direct, 1 running, 0 idle.")
    for (const child of children.slice(1)) expect(lastUserContent(inputs[3]!)).not.toContain(child.id)
    expect(yield* sessions.children(parent.id)).toHaveLength(4)
    for (const child of children.slice(1)) {
      expect(AgentRun.read((yield* sessions.get(child.id)).metadata)?.ended_at).toBe(t0 - 60_000)
    }

    // Resume hours later, after the last running child has also ended. This
    // starts a fresh loop, so no earlier step can keep a finished row visible.
    yield* status.set(children[0]!.id, { type: "idle" })
    yield* sessions.setMetadata({
      sessionID: children[0]!.id,
      metadata: {
        agentRun: {
          number: 2,
          started_at: Date.now(),
          ended_at: Date.now(),
          outcome: "completed",
          woken_by: { kind: "system" },
        },
      },
    })
    setSystemTime(t0 + 3 * 60 * 60_000)
    yield* user(parent.id, "resume working")
    yield* llm.text("resumed")
    yield* prompt.loop({ sessionID: parent.id })
    const resumed = yield* llm.inputs
    expect(resumed).toHaveLength(5)
    expect(lastUserContent(resumed[4]!)).toBe(
      `Now: ${AgentRun.formatInstant(t0 + 3 * 60 * 60_000)}.\n\nYour subagents: 0 running.`,
    )
    const stored = JSON.stringify(yield* sessions.messages({ sessionID: parent.id }))
    expect(stored).not.toContain("Your subagents:")
    expect(stored).not.toContain("Now: ")
  }),
)

// A view the model never read must not move the window's floor (the second
// external review, R2): the overflow check withdraws a step after its view was
// built, and the compaction that follows can run long. Were the floor moved by
// the withdrawn step, a child that finished during the step before it would be
// in no view the model reads. Bun's test clock stands in for the hour this
// takes; the loop and the overflow check are real.
it.instance(
  "a step the overflow check withdrew leaves the window's floor where the last sent step put it",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(preflightCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const t0 = Date.now()
      setSystemTime(t0)
      yield* Effect.addFinalizer(() => Effect.sync(() => setSystemTime()))
      const parent = yield* sessions.create({ title: "window", permission: allowAll })
      yield* seed(parent.id, { finish: "stop", userText: "earlier turn" + "h".repeat(170_000) })
      const child = yield* sessions.create({
        parentID: parent.id,
        title: "child",
        metadata: {
          [AgentManagement.METADATA_AGENT_RUN]: { number: 1, started_at: t0 - 1_000, woken_by: { kind: "system" } },
        },
      })
      yield* status.set(child.id, { type: "busy" })
      const file = path.join(dir, "window.txt")
      yield* writeText(file, "unchanged")
      yield* prompt.prompt({
        sessionID: parent.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "work" }],
      })
      // Two edit calls with arguments large enough that the third request fails
      // the overflow check. The second response and the summary wait on gates,
      // so the clock can move between them.
      const large = "x".repeat(25_000)
      const args = { filePath: file, oldString: large, newString: large }
      const second = defer<void>()
      const summary = defer<void>()
      yield* llm.tool("edit", args)
      yield* llm.push(reply().wait(second.promise).tool("edit", args).stop())
      yield* llm.push(reply().wait(summary.promise).text("summary").stop())
      yield* llm.text("done")

      const run = yield* prompt.loop({ sessionID: parent.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(2), "the second step never arrived", "10 seconds")
      // The child finishes five minutes into the second step.
      setSystemTime(t0 + 5 * 60_000)
      yield* sessions.setMetadata({
        sessionID: child.id,
        metadata: {
          [AgentManagement.METADATA_AGENT_RUN]: {
            number: 1,
            started_at: t0 - 1_000,
            ended_at: t0 + 5 * 60_000,
            outcome: "completed",
            woken_by: { kind: "system" },
          },
        },
      })
      yield* status.set(child.id, { type: "idle" })
      // The second step's response comes half an hour in; the third step is
      // built, withdrawn by the overflow check, and compaction asks for its
      // summary instead.
      setSystemTime(t0 + 30 * 60_000)
      second.resolve()
      yield* awaitWithTimeout(llm.wait(3), "the compaction never asked for its summary", "10 seconds")
      // The summary lands a quarter of an hour later, and the next step goes out.
      setSystemTime(t0 + 45 * 60_000)
      summary.resolve()
      yield* awaitWithTimeout(Fiber.await(run), "the run never finished", "15 seconds")

      const requests = yield* llm.inputs
      expect(requests).toHaveLength(4)
      const stored = yield* sessions.messages({ sessionID: parent.id })
      expect(stored.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(1)
      // The last request's view still reaches back to the second step, the
      // last one sent, so the child's end is in it.
      const tail = JSON.stringify((requests.at(-1)!.messages as unknown[]).at(-1))
      expect(tail).toContain(child.id)
      expect(tail).toContain("run 1 ended")
    }),
  45_000,
)

// T11: exercise window lifetime through the real runner, not only windowStart.
// The event listener creates a new-number continuation; a content-filter exit
// with an already-admitted input creates a same-number re-arm. Time and child
// completion positions vary independently, including the inclusive 10m edge.
for (const seed of [1501, 1502]) {
  for (const mode of ["rearm", "next", "fresh", "root"] as const) {
    it.instance(
      `view windows follow logical runs (T11 ${mode} seed ${seed})`,
      () =>
        Effect.gen(function* () {
          const { llm } = yield* useServerConfig(providerCfg)
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          const status = yield* SessionStatus.Service
          const events = yield* EventV2Bridge.Service
          const next = rng(seed)
          const t0 = Date.now()
          const prefix = seed === 1502
          const stepStart = t0 + (prefix ? 15 * 60_000 : 0)
          const resumed = stepStart + (25 + Math.floor(next() * 30)) * 60_000
          const ends = [
            ...(prefix ? [t0 + 5 * 60_000] : []),
            stepStart + (1 + Math.floor(next() * 7)) * 60_000,
            ...[-1, 0, 1].map((delta) => resumed - 600_000 + delta),
          ]
          setSystemTime(t0)
          yield* Effect.addFinalizer(() => Effect.sync(() => setSystemTime()))
          const parent = yield* sessions.create({ title: "root", permission: allowAll })
          const worker = mode === "root" ? parent : yield* subagent(parent.id, { notify: false })
          const children = yield* Effect.forEach(ends, () =>
            sessions.create({
              parentID: worker.id,
              metadata: { agentRun: { number: 1, started_at: t0, woken_by: { kind: "system" } } },
            }),
          )
          yield* Effect.forEach(children, (child) => status.set(child.id, { type: "busy" }))
          let landed = false
          const off = yield* events.listen((event) => {
            if (mode !== "next" || landed || event.type !== Session.Event.Updated.type) return Effect.void
            const data = event.data as { sessionID: string; info: Session.Info }
            if (data.sessionID !== worker.id || AgentRun.read(data.info.metadata)?.ended_at === undefined)
              return Effect.void
            landed = true
            return user(worker.id, "late").pipe(Effect.provideService(Session.Service, sessions), Effect.asVoid)
          })
          yield* Effect.addFinalizer(() => off)
          yield* user(worker.id, "first")
          const release = defer<void>()
          const prefixRelease = defer<void>()
          if (prefix) yield* llm.push(reply().wait(prefixRelease.promise).tool("glob", { pattern: "**/absent" }).stop())
          const response = reply().wait(release.promise).text("first response")
          yield* llm.push(mode === "rearm" || mode === "root" ? response.contentFilter() : response.stop())
          yield* llm.text("second response")
          const first = yield* prompt.loop({ sessionID: worker.id }).pipe(Effect.forkChild)
          yield* awaitWithTimeout(llm.wait(1), "first view missing", "10 seconds")
          if (prefix) {
            // This completion is already shown at stepStart. The later
            // content-filter exit must advance past it before the re-arm.
            setSystemTime(stepStart)
            yield* sessions.setMetadata({
              sessionID: children[0]!.id,
              metadata: {
                agentRun: {
                  number: 1,
                  started_at: t0,
                  ended_at: ends[0]!,
                  outcome: "completed",
                  woken_by: { kind: "system" },
                },
              },
            })
            yield* status.set(children[0]!.id, { type: "idle" })
            prefixRelease.resolve()
            yield* awaitWithTimeout(llm.wait(2), "view after tool missing", "10 seconds")
            const request = (yield* llm.inputs)[1]!
            expect(JSON.stringify(Array.isArray(request.messages) ? request.messages.at(-1) : undefined)).toContain(
              children[0]!.id,
            )
          }
          const before = yield* record(worker.id)
          setSystemTime(resumed)
          yield* Effect.forEach(children, (child, index) =>
            Effect.gen(function* () {
              yield* sessions.setMetadata({
                sessionID: child.id,
                metadata: {
                  agentRun: {
                    number: 1,
                    started_at: t0,
                    ended_at: ends[index]!,
                    outcome: "completed",
                    woken_by: { kind: "system" },
                  },
                },
              })
              yield* status.set(child.id, { type: "idle" })
            }),
          )
          if (mode === "rearm" || mode === "root") yield* user(worker.id, "late")
          release.resolve()
          yield* awaitWithTimeout(Fiber.await(first), "first execution stuck", "10 seconds")
          if (mode === "fresh") {
            yield* waitForIdle(worker.id)
            yield* user(worker.id, "late")
            yield* prompt.loop({ sessionID: worker.id })
          }
          yield* awaitWithTimeout(llm.wait(prefix ? 3 : 2), "second view missing", "10 seconds")
          yield* waitForIdle(worker.id)
          const after = yield* record(worker.id)
          const inputs = yield* llm.inputs
          expect(inputs).toHaveLength(prefix ? 3 : 2)
          const request = inputs.at(-1)!
          const tail = JSON.stringify(Array.isArray(request.messages) ? request.messages.at(-1) : undefined)
          // Count the same contract intervals used for row visibility, before
          // any display cap; expired sessions remain stored but not counted.
          const visible = children.filter(
            (_, index) =>
              ends[index]! >= resumed - 600_000 ||
              ((mode === "rearm" || mode === "root") && ends[index]! >= stepStart),
          )
          expect(tail).toContain(`Your subagents: ${visible.length} direct, 0 running, ${visible.length} idle.`)
          for (const [index, child] of children.entries()) {
            // The oracle is the contract's two intervals, independent of the
            // production window helper or its lifecycle state.
            const expected = visible.includes(child)
            expect(tail.includes(child.id), `${mode}/${seed}: child ${index}, ended ${ends[index]}`).toBe(expected)
          }
          expect(before?.number).toBe(mode === "root" ? undefined : 1)
          expect(after?.number).toBe(mode === "root" ? undefined : mode === "rearm" ? 1 : 2)
          expect(landed).toBe(mode === "next")
        }),
      45_000,
    )
  }
}

it.instance("a newer unfinished foreign assistant stops a running loop, and a new prompt can still resume", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const events = yield* EventV2Bridge.Service
    const chat = yield* sessions.create({ title: "foreign assistant guard", permission: allowAll })
    let foreign: MessageID | undefined
    const off = yield* events.listen((event) => {
      if (foreign || event.type !== SessionV1.Event.MessageUpdated.type) return Effect.void
      const data = event.data as { info: SessionV1.Info }
      if (data.info.sessionID !== chat.id || data.info.role !== "assistant" || data.info.finish !== "tool-calls")
        return Effect.void
      foreign = MessageID.ascending()
      return sessions
        .updateMessage({
          ...data.info,
          id: foreign,
          time: { created: Date.now() },
          finish: undefined,
          error: undefined,
        })
        .pipe(Effect.asVoid)
    })
    yield* Effect.addFinalizer(() => off)
    yield* user(chat.id, "work")
    yield* llm.tool("glob", { pattern: "**/*.absent" })
    const first = yield* prompt.loop({ sessionID: chat.id })
    expect(foreign).toBeDefined()
    expect(first.info.id).toBe(foreign!)
    expect(yield* llm.calls).toBe(1)
    yield* user(chat.id, "resume")
    yield* llm.text("resumed")
    const resumed = yield* prompt.loop({ sessionID: chat.id })
    expect(resumed.parts).toContainEqual(expect.objectContaining({ type: "text", text: "resumed" }))
    expect(yield* llm.calls).toBe(2)
  }),
)

it.instance("no view without children, and none for a parent denied agent_list", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const denied = yield* sessions.create({
      title: "root",
      permission: [...allowAll, { permission: "agent_list", pattern: "*", action: "deny" }],
    })
    const child = yield* subagent(denied.id)
    yield* user(denied.id, "look")
    yield* llm.text("nothing to see")
    yield* prompt.loop({ sessionID: denied.id })
    expect(lastUserContent((yield* llm.inputs)[0]!)).toBe("look")

    yield* user(child.id, "work")
    yield* llm.text("worked")
    yield* prompt.loop({ sessionID: child.id })
    expect(lastUserContent((yield* llm.inputs)[1]!)).toBe("work")
  }),
)

// Expectations §8: the collection is one query over the session table and the
// in-memory projection. The collector can only reach the store through
// `children` (its parameter type), so the count is of that call; the Database
// layer exposes no query hook to count SQL by table.
it.instance(
  "collecting the view over 600 children is one call to children and well under 50 ms",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const parent = yield* sessions.create({ title: "wide" })
      const now = Date.now()
      const ids = yield* Effect.forEach(
        Array.from({ length: 600 }, (_, i) => i),
        (i) =>
          sessions
            .create({
              parentID: parent.id,
              title: `c${i}`,
              ...(i % 3 === 0
                ? {
                    metadata: {
                      [AgentManagement.METADATA_AGENT_RUN]: {
                        number: 1,
                        started_at: now - i * 1_000,
                        woken_by: { kind: "system" },
                        ended_at: now - i * 500,
                        outcome: "completed",
                      },
                    },
                  }
                : {}),
            })
            .pipe(Effect.map((created) => created.id)),
      )
      yield* Effect.forEach(
        ids.filter((_, i) => i % 2 === 0),
        (id) => status.set(id, { type: "busy" }),
      )

      const calls: string[] = []
      const started = performance.now()
      const children = yield* StepTail.collectSubagents({
        sessions: {
          children: (id) => {
            calls.push("children")
            return sessions.children(id)
          },
        },
        status,
        parentID: parent.id,
      })
      const text = StepTail.renderSubagents({
        now: Date.now(),
        children,
        windowStart: Date.now() - StepTail.WINDOW_MS,
        viewer: parent.id,
      })
      const elapsed = performance.now() - started

      expect(calls).toEqual(["children"])
      expect(children).toHaveLength(600)
      // 300 running; among the idle half, 100 have a recent closed run and
      // 200 have never run. Only the first two groups belong in this view.
      expect(text).toContain("Your subagents: 400 direct, 300 running, 100 idle.")
      expect(text?.split("\n").length).toBeLessThanOrEqual(25)
      expect(elapsed).toBeLessThan(50)
    }),
  60_000,
)

// INV-6b: the run agent_send predicts for an idle target is the run its next
// report names. Through the real tool, so the message is delivered as the
// model's call would deliver it.
it.instance("agent_send predicts the run number the next report carries", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const parent = yield* (yield* Session.Service).create({ title: "root", agent: "build", permission: allowAll })
    const child = yield* subagent(parent.id)
    yield* user(child.id, "task-one")
    yield* llm.pushMatch(lastUserIs("task-one"), reply().text("one done").stop())
    yield* prompt.loop({ sessionID: child.id })
    yield* awaitNotices(parent.id, 1)
    yield* waitForIdle(parent.id)

    const send = (yield* (yield* ToolRegistry.Service).all()).find((tool) => tool.id === AGENT_SEND_TOOL_ID)!
    const ops: AgentManagement.AgentPromptOps = {
      cancel: prompt.cancel,
      resolvePromptParts: prompt.resolvePromptParts,
      prompt: (input) => prompt.prompt(input).pipe(Effect.orDie),
      deliverAsync: prompt.deliverAsync,
    }
    yield* llm.pushMatch(
      (hit) => JSON.stringify(hit.body).includes("carry on") && !JSON.stringify(hit.body).includes("<agent id="),
      reply().text("two done").stop(),
    )
    const result = yield* send.execute({ target: child.id, message: "carry on" }, {
      sessionID: parent.id,
      messageID: MessageID.ascending(),
      agent: "build",
      abort: new AbortController().signal,
      extra: { promptOps: ops },
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    } as never)
    const output = String(result.output)
    expect(output).toContain("was idle; this message starts run 2 (sent ")
    expect(output).toContain(`Accepted for ${child.id}.`)
    expect(output).not.toContain("Current state of one agent:")

    const list = yield* awaitNotices(parent.id, 2)
    expect(list[1].part.text).toContain(`<agent id="${child.id}" state="completed" run="2" ended="`)
    expect(yield* record(child.id)).toMatchObject({ number: 2, woken_by: { kind: "agent", session: parent.id } })
    yield* waitForIdle(parent.id)
  }),
)

// ---------------------------------------------------------------------------
// Issue #81: the stop hook (subplan agentmgmt-2-run-state §5.1.4)
// ---------------------------------------------------------------------------

function stopHookCfg(cap?: number) {
  return (url: string) => ({ ...providerCfg(url), ...(cap === undefined ? {} : { stop_hook_block_cap: cap }) })
}

function stepLimitCfg(url: string) {
  return { ...providerCfg(url), agent: { build: { steps: 1 } } }
}

// The last user message of each request the scripted model received.
const lastUserTexts = Effect.fn("test.lastUserTexts")(function* () {
  const llm = yield* TestLLMServer
  return (yield* llm.inputs).map((body) => {
    const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
    return last?.role === "user" && typeof last.content === "string" ? last.content : undefined
  })
})

const waitForIdle = (sessionID: SessionID) =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      return (yield* status.get(sessionID)).type === "idle" ? (true as const) : undefined
    }),
    `session ${sessionID} never went idle`,
    "10 seconds",
  )

const stopHookParts = Effect.fn("test.stopHookParts")(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  return (yield* sessions.messages({ sessionID }))
    .flatMap((msg) => msg.parts)
    .filter(
      (part): part is SessionV1.TextPart =>
        part.type === "text" && part.metadata?.kind === AgentManagement.STOP_HOOK_METADATA_KIND,
    )
})

// The continuation is the same turn going on: it keeps what the request reads
// off the latest user message — its system text and tool switches — or the
// steps after a block would run with another system and another tool set.
withStopHook.instance("the continuation message keeps the turn's system text and tool switches", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(stopHookCfg())
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    stopHook.reset([blocks(["keep going"])], child.id)
    const msg = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID: child.id,
      agent: "build",
      model: ref,
      system: "answer in one line",
      tools: { glob: false },
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: msg.id,
      sessionID: child.id,
      type: "text",
      text: "go",
    })
    yield* llm.text("first")
    yield* llm.text("second")
    yield* llm.text("the parent read the notice")
    yield* prompt.loop({ sessionID: child.id })

    const msgs = yield* MessageV2.filterCompactedEffect(child.id)
    const continuation = msgs.findLast((item) => item.info.role === "user")?.info
    expect(continuation).toMatchObject({ role: "user", system: "answer in one line", tools: { glob: false } })
    expect(continuation?.id).not.toBe(msg.id)
    yield* awaitNotices(parent.id, 1)
    yield* waitForIdle(parent.id)
  }),
)

withStopHook.instance(
  "the stop hook keeps a subagent's run going with its reasons, and the parent hears once after it allows",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(stopHookCfg())
      const prompt = yield* SessionPrompt.Service
      const parent = yield* (yield* Session.Service).create({ title: "root", permission: allowAll })
      const child = yield* subagent(parent.id)
      stopHook.reset([blocks(["check the tests first", "now update the docs"])], child.id)
      yield* user(child.id, "go")
      yield* llm.text("first answer")
      yield* llm.text("second answer")
      yield* llm.text("third answer")
      yield* llm.text("the parent read the notice")

      const result = yield* prompt.loop({ sessionID: child.id })

      expect(result.info.role).toBe("assistant")
      expect(stopHook.calls.map((call) => call.continuations)).toEqual([0, 1, 2])
      // `agent` is the turn's agent: the user() helper writes a build turn into
      // the explore child, and the hook reports what the model ran as.
      expect(stopHook.calls[0]).toMatchObject({ sessionID: child.id, parentID: parent.id, agent: "build" })
      expect(stopHook.calls[0]?.message.info.role).toBe("assistant")
      expect((yield* lastUserTexts()).slice(0, 3)).toEqual(["go", "check the tests first", "now update the docs"])
      expect(
        (yield* stopHookParts(child.id)).map((part) => [part.text, part.synthetic, part.metadata?.reason]),
      ).toEqual([
        ["check the tests first", true, "check the tests first"],
        ["now update the docs", true, "now update the docs"],
      ])
      // Exactly one report, and only after the hook allowed: the three child
      // requests precede the parent's run on the notice.
      yield* awaitNotices(parent.id, 1)
      yield* awaitWithTimeout(llm.wait(4), "the parent never ran on the notice", "5 seconds")
      expect(yield* notices(parent.id)).toHaveLength(1)
      expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "third answer" }))
      yield* waitForIdle(parent.id)
      // Two blocks, one run: the record neither moved nor closed in between.
      const run = yield* record(child.id)
      expect(run).toMatchObject({ number: 1, outcome: "completed" })
      expect(run?.previous).toBeUndefined()
    }),
  15_000,
)

withStopHook.instance(
  "the stop hook is asked at most the configured number of times in a row",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(stopHookCfg(2))
      stopHook.reset([blocks(["one", "two", "three", "four"])])
      const prompt = yield* SessionPrompt.Service
      const chat = yield* (yield* Session.Service).create({ title: "capped", permission: allowAll })
      yield* user(chat.id, "go")
      yield* llm.text("a")
      yield* llm.text("b")
      yield* llm.text("c")

      const result = yield* prompt.loop({ sessionID: chat.id })

      expect(stopHook.calls.map((call) => call.continuations)).toEqual([0, 1])
      expect(yield* llm.calls).toBe(3)
      expect(result.info.role === "assistant" && result.info.finish).toBe("stop")

      // The next message starts a new run and with it a fresh attempt: the hook
      // is asked again, up to the cap again.
      yield* user(chat.id, "more")
      yield* llm.text("d")
      yield* llm.text("e")
      yield* llm.text("f")
      yield* prompt.loop({ sessionID: chat.id })

      expect(stopHook.calls.map((call) => call.continuations)).toEqual([0, 1, 0, 1])
      expect(yield* llm.calls).toBe(6)
    }),
  15_000,
)

withStopHook.instance("a cap of zero never asks the stop hook", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(stopHookCfg(0))
    stopHook.reset([blocks(["never read"])])
    const prompt = yield* SessionPrompt.Service
    const chat = yield* (yield* Session.Service).create({ title: "off", permission: allowAll })
    yield* user(chat.id, "go")
    yield* llm.text("a")

    yield* prompt.loop({ sessionID: chat.id })

    expect(stopHook.calls).toHaveLength(0)
    expect(yield* llm.calls).toBe(1)
  }),
)

withStopHook.instance(
  "a tool call resets the stop hook's continuation count",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(stopHookCfg())
      stopHook.reset([blocks(["go on", "again"])])
      const prompt = yield* SessionPrompt.Service
      const chat = yield* (yield* Session.Service).create({ title: "reset", permission: allowAll })
      yield* user(chat.id, "go")
      yield* llm.text("a")
      yield* llm.tool("glob", { pattern: "*.nothing-here" })
      yield* llm.text("b")
      yield* llm.text("c")

      yield* prompt.loop({ sessionID: chat.id })

      // The second stop comes right after a tool step, so it is asked as a fresh
      // attempt; the third is one continuation into that attempt.
      expect(stopHook.calls.map((call) => call.continuations)).toEqual([0, 0, 1])
      expect(yield* llm.calls).toBe(4)
    }),
  15_000,
)

// A message that lands mid-run is read by this same run, not by a re-arm, so
// the count has to clear here too: a new message is a new attempt.
withStopHook.instance(
  "a message that lands mid-run makes the next stop a fresh attempt",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(stopHookCfg())
      stopHook.reset([blocks(["go on", "again"])])
      const prompt = yield* SessionPrompt.Service
      const chat = yield* (yield* Session.Service).create({ title: "landed", permission: allowAll })
      yield* user(chat.id, "go")
      yield* llm.text("a")
      // The answer to the first reason is held open while the message lands.
      const release = defer<void>()
      yield* llm.hold("b", release.promise)
      yield* llm.text("c")
      yield* llm.text("d")

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(2), "the second request never arrived", "5 seconds")
      yield* user(chat.id, "while you were answering")
      release.resolve()
      yield* awaitWithTimeout(Fiber.join(run), "the run never finished", "10 seconds")

      // The stops after "a" and after "c" are both fresh; the one after "d" is
      // the first continuation of the second attempt.
      expect(stopHook.calls.map((call) => call.continuations)).toEqual([0, 0, 1])
      expect(yield* lastUserTexts()).toEqual(["go", "go on", "while you were answering", "again"])
      expect(yield* llm.calls).toBe(4)
    }),
  15_000,
)

withStopHook.instance("a hook that throws, or blocks without a reason, lets the run end", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(stopHookCfg())
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service

    stopHook.reset([
      () => {
        throw new Error("plugin broke")
      },
    ])
    const broken = yield* sessions.create({ title: "throws", permission: allowAll })
    yield* user(broken.id, "go")
    yield* llm.text("a")
    const first = yield* prompt.loop({ sessionID: broken.id })
    expect(stopHook.calls).toHaveLength(1)
    expect(first.info.role === "assistant" && first.info.finish).toBe("stop")

    stopHook.reset([blocks([""])])
    const silent = yield* sessions.create({ title: "no reason", permission: allowAll })
    yield* user(silent.id, "go")
    yield* llm.text("b")
    const second = yield* prompt.loop({ sessionID: silent.id })
    expect(stopHook.calls).toHaveLength(1)
    expect(second.info.role === "assistant" && second.info.finish).toBe("stop")
    expect(yield* llm.calls).toBe(2)
  }),
)

withStopHook.instance("runs that end on an error, a truncation or the step limit are not gated", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(stopHookCfg())
    stopHook.reset([blocks(["never read"])])
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service

    // A content filter is a terminal assistant error: the loop leaves through
    // the error branch, before the exit branch that asks the hook.
    const failed = yield* sessions.create({ title: "error", permission: allowAll })
    yield* user(failed.id, "go")
    yield* llm.push(reply().contentFilter())
    const errored = yield* prompt.loop({ sessionID: failed.id })
    expect(errored.info.role === "assistant" && errored.info.error?.name).toBe("ContentFilterError")
    expect(stopHook.calls).toHaveLength(0)

    const truncated = yield* sessions.create({ title: "length", permission: allowAll })
    yield* user(truncated.id, "go")
    yield* llm.push(reply().text("cut").length())
    const result = yield* prompt.loop({ sessionID: truncated.id })
    expect(result.info.role === "assistant" && result.info.finish).toBe("length")
    expect(stopHook.calls).toHaveLength(0)
  }),
)

// §5.1.4: the exits the hook never sees still end the run for the parent —
// each reports, and the hook is not asked once. A rejected permission is the
// in-step `result === "stop"` break; the three are subagents so the report
// is observable.
withStopHook.instance(
  "an error, a truncation or a rejected permission ends a subagent's run unasked, and the parent still hears",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(stopHookCfg())
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "root", permission: allowAll })
      const failing = yield* subagent(parent.id)
      const truncated = yield* subagent(parent.id)
      const denied = yield* sessions.create({
        parentID: parent.id,
        title: "denied (@explore subagent)",
        agent: "explore",
        permission: [...allowAll, { permission: "glob", pattern: "*", action: "ask" }],
        metadata: {
          [AgentManagement.METADATA_AGENT_DESCRIPTION]: "denied",
          [AgentManagement.METADATA_AGENT_NOTIFY]: true,
        },
      })
      // Blocks only the children: the parent's runs on the notices end as
      // they like, and only the children's asks count.
      const children = new Set<string>([failing.id, truncated.id, denied.id])
      stopHook.reset([
        (input, output) => {
          if (!children.has(input.sessionID)) return
          output.decision = "block"
          output.reason = "never read"
        },
      ])

      yield* user(failing.id, "fail-task")
      yield* llm.pushMatch(lastUserIs("fail-task"), reply().contentFilter())
      yield* prompt.loop({ sessionID: failing.id })
      yield* user(truncated.id, "cut-task")
      yield* llm.pushMatch(lastUserIs("cut-task"), reply().text("cut").usage({ input: 10, output: 10 }).length())
      yield* prompt.loop({ sessionID: truncated.id })
      // A deny rule would only hide the tool; the stop is the rejection of an
      // ask, answered here as the user would answer it.
      yield* user(denied.id, "deny-task")
      yield* llm.pushMatch(lastUserIs("deny-task"), reply().tool("glob", { pattern: "*.nothing-denied" }))
      const run = yield* prompt.loop({ sessionID: denied.id }).pipe(Effect.forkChild)
      const permission = yield* Permission.Service
      const asked = yield* pollWithTimeout(
        permission.list().pipe(Effect.map((list) => list.find((request) => request.sessionID === denied.id))),
        "the glob call never asked for permission",
        "10 seconds",
      )
      yield* permission.reply({ requestID: asked.id, reply: "reject" })
      yield* awaitWithTimeout(Fiber.await(run), "the denied run never finished", "10 seconds")

      const list = yield* awaitNotices(parent.id, 3)
      expect(stopHook.calls.filter((call) => children.has(call.sessionID))).toHaveLength(0)
      expect(list.map((item) => String(item.part.metadata?.summary).split(" (run")[0]).toSorted()).toEqual([
        "Agent failed: denied",
        "Agent failed: look around",
        "Agent failed: look around",
      ])
      yield* waitForIdle(parent.id)
    }),
  30_000,
)

withStopHook.instance("the step limit ends the run without asking the stop hook, and a subagent still reports", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(stepLimitCfg)
    stopHook.reset([blocks(["never read"])])
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "limited", permission: allowAll })
    yield* user(chat.id, "go")
    yield* llm.text("a")

    yield* prompt.loop({ sessionID: chat.id })

    expect(stopHook.calls).toHaveLength(0)
    expect(yield* llm.calls).toBe(1)

    const parent = yield* sessions.create({ title: "root", permission: allowAll })
    const child = yield* subagent(parent.id)
    // Scoped to the child: the parent's run on the notice is not under test.
    stopHook.reset([blocks(["never read"])], child.id)
    yield* user(child.id, "limited-task")
    yield* llm.pushMatch(lastUserIs("limited-task"), reply().text("limited done").stop())
    yield* prompt.loop({ sessionID: child.id })
    const [notice] = yield* awaitNotices(parent.id, 1)
    expect(stopHook.calls).toHaveLength(0)
    expect(String(notice.part.metadata?.summary)).toMatch(/^Agent completed: look around \(run 1, ended /)
    yield* waitForIdle(parent.id)
  }),
)

withStopHook.instance("with several plugins the last one to write the decision wins", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(stopHookCfg())
    stopHook.reset([
      blocks(["keep going"]),
      (_input, output) => {
        output.decision = "allow"
      },
    ])
    const prompt = yield* SessionPrompt.Service
    const chat = yield* (yield* Session.Service).create({ title: "plugins", permission: allowAll })
    yield* user(chat.id, "go")
    yield* llm.text("a")

    yield* prompt.loop({ sessionID: chat.id })

    expect(stopHook.calls).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

// T8: random runs under a random cap, one instance per seed so each gets its
// own cap. A step is a tool call, a final answer (the hook is asked), or a
// final answer with a message landing while it streams, which the loop reads
// in the same run instead of stopping. The scripted hook blocks until its
// reasons run out; streaks may pass the cap. The oracle is the definition: the
// count clears on a tool step and on a landed message, grows by one per block,
// and at the cap the run ends unasked. The child never goes idle before an
// ask, and the parent hears once, after the last one.
for (let n = 0; n < 12; n++) {
  const next = rng(7100 + n)
  const cap = 1 + Math.floor(next() * 8)
  const steps: Array<"tool" | "text" | "steer"> = []
  const reasons: string[] = []
  const expected: number[] = []
  let count = 0
  while (true) {
    const roll = next()
    const kind = steps.length >= 14 ? "text" : roll < 0.25 ? "tool" : roll < 0.4 ? "steer" : "text"
    steps.push(kind)
    if (kind !== "text") {
      count = 0
      continue
    }
    if (count >= cap) break
    expected.push(count)
    if (steps.length >= 14 || next() >= 0.7) break
    reasons.push(`reason ${n}-${reasons.length}`)
    count += 1
  }

  withStopHook.instance(
    `stop hook continuations over a random run match the definition and the parent hears once (seed ${7100 + n})`,
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig(stopHookCfg(cap))
        const prompt = yield* SessionPrompt.Service
        const events = yield* EventV2Bridge.Service
        const parent = yield* (yield* Session.Service).create({ title: `root ${n}`, permission: allowAll })
        const child = yield* subagent(parent.id)
        let idle = 0
        const off = yield* events.listen((event) => {
          if (
            event.type === SessionStatus.Event.Idle.type &&
            (event.data as { sessionID: string }).sessionID === child.id
          )
            idle += 1
          return Effect.void
        })
        // What each ask saw: idle events on the child so far, and when it was.
        const asks: { idle: number; at: number }[] = []
        stopHook.reset(
          [
            () => {
              asks.push({ idle, at: Date.now() })
            },
            blocks(reasons),
          ],
          child.id,
        )
        yield* user(child.id, `go ${n}`)
        const gates = steps.map(() => defer<void>())
        for (const [index, step] of steps.entries()) {
          // Distinct patterns: repeated tool steps would put a step tail where
          // the request's last user message is read below.
          if (step === "tool") yield* llm.tool("glob", { pattern: `*.nothing-${n}-${index}` })
          else if (step === "steer") yield* llm.hold(`text ${n}`, gates[index]!.promise)
          else yield* llm.text(`text ${n}`)
        }
        yield* llm.text(`parent ${n}`)

        const run = yield* prompt.loop({ sessionID: child.id }).pipe(Effect.forkChild)
        for (const [index, step] of steps.entries()) {
          if (step !== "steer") continue
          yield* awaitWithTimeout(llm.wait(index + 1), `request ${index + 1} never arrived`, "10 seconds")
          yield* user(child.id, `landed ${n}-${index}`)
          gates[index]!.resolve()
        }
        yield* awaitWithTimeout(Fiber.join(run), "the run never finished", "30 seconds")

        const plan = `cap ${cap} steps ${steps.join(",")}`
        expect(
          stopHook.calls.map((call) => call.continuations),
          plan,
        ).toEqual(expected)
        expect(
          (yield* stopHookParts(child.id)).map((part) => part.text),
          plan,
        ).toEqual(reasons)
        // Each request's last user message: the prompt, then whichever came
        // last of the hook's reason and a landed message; after a tool step
        // the request ends with the tool result instead. Every final answer
        // but the last was blocked, so reasons line up with the text steps.
        const lastTexts: (string | undefined)[] = []
        let lastText = `go ${n}`
        let blocked = 0
        for (const [index, step] of steps.entries()) {
          lastTexts.push(steps[index - 1] === "tool" ? undefined : lastText)
          if (step === "steer") lastText = `landed ${n}-${index}`
          if (step === "text" && blocked < reasons.length) lastText = reasons[blocked++]!
        }
        expect((yield* lastUserTexts()).slice(0, steps.length), plan).toEqual(lastTexts)
        expect(
          asks.map((ask) => ask.idle),
          plan,
        ).toEqual(asks.map(() => 0))

        const [notice] = yield* awaitNotices(parent.id, 1)
        expect(notice.info.time.created, plan).toBeGreaterThanOrEqual(asks.at(-1)!.at)
        yield* awaitWithTimeout(llm.wait(steps.length + 1), "the parent never ran on the notice", "5 seconds")
        expect(yield* notices(parent.id), plan).toHaveLength(1)
        yield* waitForIdle(child.id)
        yield* waitForIdle(parent.id)
        expect(idle, plan).toBeGreaterThanOrEqual(1)
        yield* off
      }),
    60_000,
  )
}

it.instance("proactive usage compaction retains both unprocessed users", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(preflightCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const previous = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updateMessage({ ...previous.assistant, tokens: { ...previous.assistant.tokens, input: 100_001 } })
    const one = yield* user(chat.id, "first-new-user-to-process")
    const two = yield* user(chat.id, "second-new-user-to-process")
    yield* llm.text("summary for older completed work")
    yield* llm.text("finished current work")
    yield* prompt.loop({ sessionID: chat.id })
    const hits = yield* llm.hits
    expect(hits).toHaveLength(2)
    const after = JSON.stringify(hits[1].body)
    expect(after).toContain("second-new-user-to-process")
    expect(after).toContain("first-new-user-to-process")
    const visible = yield* MessageV2.filterCompactedEffect(chat.id)
    expect(visible.filter((m) => m.info.id === one.id || m.info.id === two.id).map((m) => m.info.id)).toEqual([
      one.id,
      two.id,
    ])
  }),
)

it.instance("rejecting a usage continuation retains the original pending user", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(preflightCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const previous = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updateMessage({ ...previous.assistant, tokens: { ...previous.assistant.tokens, input: 100_001 } })
    const u1 = yield* user(chat.id, "the-real-user-task-pending-through-both-compactions")
    yield* llm.text("summary of completed work")
    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* llm.text("short second summary")
    yield* llm.text("done")
    yield* prompt.loop({ sessionID: chat.id })
    const hits = yield* llm.hits
    expect(hits).toHaveLength(4)
    expect(JSON.stringify(hits[1].body)).toContain("the-real-user-task-pending-through-both-compactions")
    const projected = yield* MessageV2.filterCompactedEffect(chat.id)
    expect(projected.map((m) => m.info.id)).toContain(u1.id)
    expect(JSON.stringify(hits[3].body)).toContain("the-real-user-task-pending-through-both-compactions")
  }),
)

it.instance("a rejected continuation retains real inputs received during its usage summary", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(preflightCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const previous = yield* seed(chat.id, { finish: "tool-calls" })
    yield* sessions.updateMessage({ ...previous.assistant, tokens: { ...previous.assistant.tokens, input: 100_001 } })
    const gate = yield* Deferred.make<void>()
    yield* llm.push(reply().wait(deferredAsPromise(gate)).text("summary of completed work").stop())
    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* llm.text("short second summary")
    yield* llm.text("finished final work")
    const work = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* awaitWithTimeout(llm.wait(1), "first usage summary not started", "5 seconds")
    const late = yield* user(chat.id, "new-task-arriving-while-summary-in-flight")
    yield* Deferred.succeed(gate, undefined)
    yield* Fiber.join(work)
    const hits = yield* llm.hits
    expect(hits).toHaveLength(4)
    expect(JSON.stringify(hits[1].body)).toContain("new-task-arriving-while-summary-in-flight")
    const projected = yield* MessageV2.filterCompactedEffect(chat.id)
    expect({
      originalIdInProjection: projected.some((m) => m.info.id === late.id),
      realInputInFinalRequest: JSON.stringify(hits[3].body).includes("new-task-arriving-while-summary-in-flight"),
    }).toEqual({ originalIdInProjection: true, realInputInFinalRequest: true })
  }),
)

it.instance("provider rejection preserves consecutive unanswered original users", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), compaction: { tail_turns: 0 } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pending batch" })
    yield* seed(chat.id, { finish: "stop", userText: "older finished work" })
    const first = yield* user(chat.id, "first pending instruction")
    const second = yield* user(chat.id, "second pending instruction")
    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* llm.text("earlier progress")
    yield* llm.text("completed both")
    yield* prompt.loop({ sessionID: chat.id })
    const hits = yield* llm.hits
    expect(hits).toHaveLength(3)
    for (const text of ["first pending instruction", "second pending instruction"]) {
      expect(JSON.stringify(hits[1]!.body)).not.toContain(text)
      expect(JSON.stringify(hits[2]!.body).split(text)).toHaveLength(2)
    }
    const view = yield* MessageV2.filterCompactedEffect(chat.id)
    expect(view.filter((m) => m.info.id === first.id || m.info.id === second.id).map((m) => m.info.id)).toEqual([
      first.id,
      second.id,
    ])
  }),
)

it.instance(
  "overflow recovery downgrades media anywhere in the selected unanswered batch",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => {
        const config = preflightCfg(url)
        const test = config.provider.test
        return {
          ...config,
          provider: {
            test: {
              ...test,
              models: {
                "test-model": {
                  ...test.models["test-model"],
                  attachment: true,
                  modalities: { input: ["text", "image"], output: ["text"] },
                },
              },
            },
          },
        }
      })
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const run = Effect.runPromiseWith(yield* Effect.context<Session.Service | Database.Service>())
      const attachment = "data:image/png;base64," + "Q".repeat(400_000)
      yield* Effect.promise(() =>
        FastCheck.assert(
          FastCheck.asyncProperty(
            FastCheck.array(FastCheck.boolean(), { minLength: 1, maxLength: 4 }).filter((batch) =>
              batch.includes(true),
            ),
            (batch) =>
              run(
                Effect.gen(function* () {
                  const chat = yield* sessions.create({ title: "Pending attachments" })
                  yield* seed(chat.id, { finish: "stop" })
                  const inputs = yield* Effect.forEach(batch, (media, index) =>
                    Effect.gen(function* () {
                      const row = yield* user(chat.id, "pending-task-" + index)
                      if (media)
                        yield* sessions.updatePart({
                          type: "file",
                          id: PartID.ascending(),
                          messageID: row.id,
                          sessionID: chat.id,
                          filename: "pending-" + index + ".png",
                          mime: "image/png",
                          url: attachment,
                        })
                      return row.id
                    }),
                  )
                  const before = yield* llm.calls
                  yield* llm.text("Summary of earlier work")
                  yield* llm.text("Recovered task")
                  const result = yield* prompt.loop({ sessionID: chat.id })
                  const hits = (yield* llm.hits).slice(before)
                  expect(result.info).toMatchObject({ finish: "stop" })
                  expect(hits).toHaveLength(2)
                  const body = JSON.stringify(hits[1]?.body)
                  const view = yield* MessageV2.filterCompactedEffect(chat.id)
                  expect(view.filter((row) => inputs.includes(row.info.id)).map((row) => row.info.id)).toEqual(inputs)
                  for (const [index, hasMedia] of batch.entries()) {
                    expect(body).toContain("pending-task-" + index)
                    if (!hasMedia) continue
                    expect(body).toContain("[Attached image/png: pending-" + index + ".png]")
                    const original = yield* MessageV2.get({ sessionID: chat.id, messageID: inputs[index]! })
                    expect(original.parts.find((p) => p.type === "file")?.url).toBe(attachment)
                  }
                }),
              ),
          ),
          { seed: 600701, numRuns: 5, examples: [[[false, true]], [[true, true]], [[true, false, true]]] },
        ),
      )
    }),
  30_000,
)

withFilePlugin.instance(
  "a plugin pruning the provider view cannot change the durable overflow boundary",
  () =>
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      const llm = yield* TestLLMServer
      const plugin = path.join(dir, "prune-view.ts")
      yield* writeText(
        plugin,
        `export default async () => ({
      "experimental.chat.messages.transform": async (_input, { messages }) => {
        const command = messages.flatMap(row => row.parts).find(part => part.text?.startsWith("transform current request: "))
        if (!command || !messages[0]?.parts.some(part => part.text === "completed prefix")) return
        const [drop, reverse] = JSON.parse(command.text.slice("transform current request: ".length))
        messages.splice(0, drop)
        if (reverse) messages.reverse()
      }
    })`,
      )
      yield* writeConfig(dir, {
        ...providerCfg(llm.url),
        compaction: { tail_turns: 0 },
        plugin: [pathToFileURL(plugin).href],
      })
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const run = Effect.runPromiseWith(yield* Effect.context<Session.Service | Database.Service>())
      yield* Effect.promise(() =>
        FastCheck.assert(
          FastCheck.asyncProperty(FastCheck.integer({ min: 0, max: 3 }), FastCheck.boolean(), (drop, reverse) =>
            run(
              Effect.gen(function* () {
                const chat = yield* sessions.create({ title: "Pruned request" })
                yield* seed(chat.id, { finish: "stop", userText: "completed prefix" })
                const a = yield* user(chat.id, "first pending instruction")
                const b = yield* user(chat.id, "transform current request: " + JSON.stringify([drop, reverse]))
                const before = yield* llm.calls
                yield* llm.error(413, { error: { message: "request entity too large" } })
                yield* llm.text("Prior progress")
                yield* llm.text("Completed both tasks")
                const result = yield* prompt.loop({ sessionID: chat.id })
                expect(result.info).toMatchObject({ finish: "stop" })
                const hits = (yield* llm.hits).slice(before)
                expect(hits).toHaveLength(3)
                expect(JSON.stringify(hits[0]?.body).includes("first pending instruction")).toBe(drop < 3)
                expect(JSON.stringify(hits[1]?.body)).toContain("completed prefix")
                expect(JSON.stringify(hits[2]?.body)).toContain("first pending instruction")
                const view = yield* MessageV2.filterCompactedEffect(chat.id)
                expect(view[0]?.parts[0]).toMatchObject({
                  type: "compaction",
                  protected_from: a.id,
                  request_user_id: b.id,
                })
                expect(view.slice(2, 4).map((row) => row.info.id)).toEqual([a.id, b.id])
              }),
            ),
          ),
          {
            seed: 600703,
            numRuns: 6,
            examples: [
              [3, false],
              [0, true],
              [2, true],
            ],
          },
        ),
      )
    }),
  30_000,
)

it.instance(
  "overflow recovery preserves unanswered user turns across assistant finish error and tool-calls",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        compaction: { tail_turns: 0 },
      }))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const dir = (yield* TestInstance).directory

      // Case 1: failed assistant (finish: "error") between two unanswered user messages.
      const chat1 = yield* sessions.create({ title: "Error between pending users" })
      yield* seed(chat1.id, { finish: "stop", userText: "old completed work" })
      const u1 = yield* user(chat1.id, "first-unanswered-before-error")
      yield* sessions.updateMessage({
        id: MessageID.ascending(),
        parentID: u1.id,
        role: "assistant",
        sessionID: chat1.id,
        mode: "build",
        agent: "build",
        path: { cwd: dir, root: dir },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: ProviderV2.ID.make("test"),
        finish: "error",
        error: new NamedError.Unknown({ message: "provider failed" }).toObject(),
        time: { created: Date.now(), completed: Date.now() },
      })
      const u2 = yield* user(chat1.id, "second-user-after-error")
      yield* llm.error(413, { error: { message: "request entity too large" } })
      yield* llm.text("Summary of old completed work")
      yield* llm.text("Recovered both pending inputs")

      const res1 = yield* prompt.loop({ sessionID: chat1.id })
      expect(res1.info).toMatchObject({ finish: "stop" })
      const view1 = yield* MessageV2.filterCompactedEffect(chat1.id)
      expect(view1[0]?.parts[0]).toMatchObject({
        type: "compaction",
        protected_from: u1.id,
        request_user_id: u2.id,
      })
      const hits1 = yield* llm.hits
      expect(JSON.stringify(hits1.at(-1)?.body)).toContain("first-unanswered-before-error")
      expect(JSON.stringify(hits1.at(-1)?.body)).toContain("second-user-after-error")

      // Case 2: reactive 413 removes the zero-part rejected assistant placeholder and keeps summary.n exact.
      const rows1 = yield* sessions.messages({ sessionID: chat1.id })
      const summaryRow = rows1.find((r) => r.info.role === "assistant" && r.info.summary)
      expect(summaryRow?.info.role === "assistant" && summaryRow.info.n).toBe(3)
      const orphanAssistants = rows1.filter(
        (r) => r.info.role === "assistant" && !r.info.summary && !r.info.finish && r.parts.length === 0,
      )
      expect(orphanAssistants).toHaveLength(0)

      // Case 3: intermediate tool-calls step followed by steering user before 413.
      const chat2 = yield* sessions.create({ title: "Tool-calls before steer" })
      yield* seed(chat2.id, { finish: "stop", userText: "ancient work" })
      const t1 = yield* user(chat2.id, "original-task-before-tool-call")
      const toolAssistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        parentID: t1.id,
        role: "assistant",
        sessionID: chat2.id,
        mode: "build",
        agent: "build",
        path: { cwd: dir, root: dir },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: ProviderV2.ID.make("test"),
        finish: "tool-calls",
        time: { created: Date.now(), completed: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: toolAssistant.id,
        sessionID: chat2.id,
        type: "tool",
        callID: "call_mid_turn",
        tool: "read",
        state: {
          status: "completed",
          input: { filePath: path.join(dir, "mid.txt") },
          output: "mid-tool-output",
          title: "mid.txt",
          metadata: {},
          time: { start: 1, end: 2 },
        },
      })
      const t2 = yield* user(chat2.id, "steering-input-mid-turn")
      const before2 = yield* llm.calls
      yield* llm.error(413, { error: { message: "request entity too large" } })
      yield* llm.text("Summary of ancient work")
      yield* llm.text("Recovered full tool turn")

      const res2 = yield* prompt.loop({ sessionID: chat2.id })
      expect(res2.info).toMatchObject({ finish: "stop" })
      const view2 = yield* MessageV2.filterCompactedEffect(chat2.id)
      expect(view2[0]?.parts[0]).toMatchObject({
        type: "compaction",
        protected_from: t1.id,
        request_user_id: t2.id,
      })
      const hits2 = (yield* llm.hits).slice(before2)
      expect(JSON.stringify(hits2.at(-1)?.body)).toContain("original-task-before-tool-call")
      expect(JSON.stringify(hits2.at(-1)?.body)).toContain("steering-input-mid-turn")
    }),
  20_000,
)

it.instance(
  "overflow compaction caps post-compaction restoration to remaining headroom on tight context windows",
  () =>
    Effect.gen(function* () {
      const { llm, dir } = yield* useServerConfig((url) => {
        const cfg = providerCfg(url)
        const test = cfg.provider.test
        return {
          ...cfg,
          provider: {
            ...cfg.provider,
            test: {
              ...test,
              models: {
                "test-model": {
                  ...test.models["test-model"],
                  limit: { context: 46_000, output: 10_000 },
                },
              },
            },
          },
        }
      })
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Tight context overflow" })

      // Write three ~12 KiB quote/newline-heavy JSON files that would blow both /3 and /4 willOverflow if uncapped.
      const files = ["a.txt", "b.txt", "c.txt"].map((name) => path.join(dir, name))
      for (const file of files) yield* writeText(file, `${path.basename(file)}\n` + '{"k":"v","p":"\\\\"}\n'.repeat(600))

      const oldUser = yield* user(chat.id, "older history " + "h".repeat(120_000))
      const oldAssistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        parentID: oldUser.id,
        role: "assistant",
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        path: { cwd: dir, root: dir },
        cost: 0,
        tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: ProviderV2.ID.make("test"),
        finish: "tool-calls",
        time: { created: Date.now(), completed: Date.now() },
      })
      for (const [idx, file] of files.entries()) {
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: oldAssistant.id,
          sessionID: chat.id,
          type: "tool",
          callID: `call_tight_${idx}`,
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: file },
            output: `read ${path.basename(file)}`,
            title: path.basename(file),
            metadata: { display: { type: "file", path: file } },
            time: { start: 1, end: 2 },
          },
        })
      }
      const oldReply = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        parentID: oldUser.id,
        role: "assistant",
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        path: { cwd: dir, root: dir },
        cost: 0,
        tokens: { input: 5_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: ProviderV2.ID.make("test"),
        finish: "stop",
        time: { created: Date.now(), completed: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: oldReply.id,
        sessionID: chat.id,
        type: "text",
        text: "finished reading files",
      })
      // Large current turn plus default tool schemas leaves <8k headroom after compaction.
      yield* user(chat.id, "current tight turn " + "q".repeat(12_000))

      yield* llm.text("compact summary of older history")
      yield* llm.text("answered within tight window")

      const result = yield* awaitWithTimeout(
        prompt.loop({ sessionID: chat.id }),
        "tight overflow loop did not terminate",
        "10 seconds",
      )
      expect(yield* llm.calls).toBe(2)
      expect(result.info).toMatchObject({ role: "assistant", finish: "stop" })
      expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
      expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "answered within tight window" }))
    }),
  20_000,
)

it.instance(
  "SessionPrompt respects compaction.restoration.enabled=false",
  () =>
    Effect.gen(function* () {
      const { llm, dir } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        compaction: { restoration: { enabled: false } },
      }))
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service

      const disabledChat = yield* sessions.create({ title: "Restoration disabled" })
      const disabledFile = path.join(dir, "disabled-restore.md")
      yield* writeText(disabledFile, "DISABLED-SHOULD-NOT-APPEAR")
      const seeded = yield* seed(disabledChat.id, { finish: "stop" })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: seeded.assistant.id,
        sessionID: disabledChat.id,
        type: "tool",
        callID: "call_disabled_read",
        tool: "read",
        state: {
          status: "completed",
          input: { filePath: disabledFile },
          output: "read file",
          title: "disabled-restore.md",
          metadata: { display: { type: "file", path: disabledFile } },
          time: { start: 1, end: 2 },
        },
      })
      yield* user(disabledChat.id, "trigger overflow")
      yield* llm.error(400, { error: { message: "Prompt exceeds max length" } })
      yield* llm.text("summary-disabled")
      yield* llm.text("done-disabled")

      yield* prompt.loop({ sessionID: disabledChat.id })
      const disabledBody = JSON.stringify((yield* llm.hits).at(-1)?.body)
      expect(disabledBody).not.toContain("DISABLED-SHOULD-NOT-APPEAR")
      expect(disabledBody).not.toContain("opencode:restoration")
    }),
  20_000,
)

it.instance(
  "SessionPrompt wires Todo.Service into post-compaction restoration when enabled",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const todos = yield* Todo.Service

      const enabledChat = yield* sessions.create({ title: "Restoration todos" })
      yield* todos.update({
        sessionID: enabledChat.id,
        todos: [{ content: "TODO-WIRED-IN-PROMPT", status: "in_progress", priority: "high" }],
      })
      yield* seed(enabledChat.id, { finish: "stop" })
      yield* user(enabledChat.id, "trigger todo restoration")
      yield* llm.error(400, { error: { message: "Prompt exceeds max length" } })
      yield* llm.text("summary-todos")
      yield* llm.text("done-todos")

      yield* prompt.loop({ sessionID: enabledChat.id })
      const enabledBody = JSON.stringify((yield* llm.hits).at(-1)?.body)
      expect(enabledBody).toContain("TODO-WIRED-IN-PROMPT")
    }),
  20_000,
)
