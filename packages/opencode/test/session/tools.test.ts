import { describe, expect } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Agent } from "@/agent/agent"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SessionProcessor } from "@/session/processor"
import { SessionTools } from "@/session/tools"
import { DoomLoop } from "@/session/doom-loop"
import { Tool } from "@/tool/tool"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { Plugin } from "@/plugin"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Effect, Layer, Schema } from "effect"
import type { Success } from "effect/Effect"
import { testEffect } from "../lib/effect"
import { oracle } from "../lib/doom-loop-oracle"

const callID = "call-test"
const sessionID = SessionID.make("ses_test")
const messageID = MessageID.ascending()
const partID = PartID.ascending()

const agent: Agent.Info = {
  name: "build",
  mode: "primary",
  options: {},
  permission: [{ permission: "*", pattern: "*", action: "allow" }],
}

const model = {
  providerID: ProviderV2.ID.make("test"),
  api: { id: "test-model" },
} as Provider.Model

function fakeMcp() {
  return MCP.Service.of({
    tools: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
  } as Partial<MCP.Interface> as MCP.Interface)
}

const fakePlugin = Plugin.Service.of({
  init: () => Effect.void,
  list: () => Effect.succeed([]),
  trigger: (_name, _input, output) => Effect.succeed(output),
} satisfies Plugin.Interface)

const fakePermission = Permission.Service.of({
  ask: () => Effect.void,
  reply: () => Effect.void,
  list: () => Effect.succeed([]),
} satisfies Permission.Interface)

const fakeTruncate = Truncate.Service.of({
  cleanup: () => Effect.void,
  write: () => Effect.succeed("output.txt"),
  output: (text: string) => Effect.succeed({ content: text, truncated: false }),
  limits: () => Effect.succeed({ maxLines: 2000, maxBytes: 50 * 1024 }),
} satisfies Truncate.Interface)

let echoed = 0

const fakeAgent = Agent.Service.of({
  get: () => Effect.succeed(agent),
  list: () => Effect.succeed([agent]),
  defaultInfo: () => Effect.succeed(agent),
  defaultAgent: () => Effect.succeed(agent.name),
} as Partial<Agent.Interface> as Agent.Interface)

const layer = Layer.mergeAll(
  Layer.succeed(Plugin.Service, fakePlugin),
  Layer.succeed(Permission.Service, fakePermission),
  Layer.succeed(MCP.Service, fakeMcp()),
  Layer.succeed(Truncate.Service, fakeTruncate),
  Layer.succeed(Agent.Service, fakeAgent),
  RuntimeFlags.layer(),
  Layer.succeed(
    ToolRegistry.Service,
    ToolRegistry.Service.of({
      ids: () => Effect.succeed(["timing", "echo"]),
      all: () => Effect.succeed([]),
      named: () => Effect.die("unused"),
      tools: () =>
        Effect.succeed([
          {
            id: "timing",
            description: "updates metadata more than once",
            parameters: Schema.Struct({}),
            jsonSchema: { type: "object", properties: {} },
            execute: (_args, ctx) =>
              Effect.gen(function* () {
                yield* ctx.metadata({ metadata: { output: "first" } })
                yield* ctx.metadata({ metadata: { output: "second" } })
                return { title: "timing", metadata: {}, output: "done" }
              }),
          } satisfies Tool.Def,
          {
            id: "echo",
            description: "counts how often it really runs",
            parameters: Schema.Struct({}),
            jsonSchema: { type: "object", properties: {} },
            execute: () =>
              Effect.sync(() => {
                echoed++
                return { title: "echo", metadata: {}, output: "done" }
              }),
          } satisfies Tool.Def,
        ]),
    }),
  ),
)

const it = testEffect(layer)

it.effect("preserves running tool start time across metadata updates", () =>
  Effect.gen(function* () {
    const state: SessionV1.ToolPart = {
      id: partID,
      sessionID,
      messageID,
      type: "tool",
      tool: "timing",
      callID,
      state: {
        status: "running",
        input: {},
        time: { start: 100 },
      },
    }
    const updates: number[] = []
    const processor = {
      message: {
        id: messageID,
        sessionID,
        role: "assistant",
        parentID: MessageID.ascending(),
        agent: "build",
        mode: "build",
        path: { cwd: "/tmp", root: "/tmp" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: ProviderV2.ID.make("test"),
        time: { created: 1 },
      } satisfies SessionV1.Assistant,
      updateToolCall: (_toolCallID, update) =>
        Effect.sync(() => {
          const next = update(state)
          state.state = next.state
          if (state.state.status === "running") updates.push(state.state.time.start)
          return state
        }),
      completeToolCall: () => Effect.void,
    } satisfies Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">

    const tools = yield* SessionTools.resolve({
      agent,
      model,
      session: { id: sessionID, permission: [] } as unknown as Session.Info,
      processor,
      bypassAgentCheck: false,
      messages: [],
      promptOps: {} as never,
    })
    const execute = tools.timing.execute
    if (!execute) throw new Error("timing tool is missing execute")

    yield* Effect.promise(() =>
      execute(
        {},
        {
          toolCallId: callID,
          abortSignal: new AbortController().signal,
          messages: [],
        },
      ),
    )

    expect(updates).toEqual([100, 100])
    expect(state.state.status).toBe("running")
    if (state.state.status === "running") {
      expect(state.state.time.start).toBe(100)
    }
  }),
)

// Fix doc session-fix-step-tail-repeat-and-agents, §4.2: one guarded table is
// one model response. Its third identical call in a row is refused before the
// tool runs; a different call breaks the streak; a doom_loop allow rule opts out.
const REFUSED = "Not run: within this one response, the same tool calls have now been repeated three times in a row."

// Resolves one tool table, runs the echo calls through it in order, and reports
// each call as "ran" or its error text, plus how often echo really ran.
const echoResponse = Effect.fn("test.echoResponse")(function* (doomLoop: "ask" | "allow", values: readonly unknown[]) {
  echoed = 0
  const guarded = {
    ...agent,
    permission: [
      { permission: "*", pattern: "*", action: "allow" as const },
      { permission: "doom_loop", pattern: "*", action: doomLoop },
    ],
  }
  const session = { id: sessionID, permission: [] } as unknown as Session.Info
  const tools = SessionTools.refuseRepeats(
    yield* SessionTools.resolve({
      agent: guarded,
      model,
      session,
      processor: {
        message: { id: messageID } as SessionV1.Assistant,
        updateToolCall: () => Effect.die("unused"),
        completeToolCall: () => Effect.void,
      },
      bypassAgentCheck: false,
      messages: [],
      promptOps: {} as never,
    }),
    { agent: guarded, session },
  )
  const execute = tools.echo.execute
  if (!execute) throw new Error("echo tool is missing execute")
  const seen = yield* Effect.forEach(values, (value, index) =>
    Effect.promise(() =>
      Promise.resolve(
        execute({ value }, { toolCallId: `call-${index}`, abortSignal: new AbortController().signal, messages: [] }),
      ).then(
        () => "ran",
        (error: Error) => error.message,
      ),
    ),
  )
  return { seen, echoed }
})

it.effect("refuses the third identical call in a row within one resolved tool table", () =>
  Effect.gen(function* () {
    const values = ["a", "a", "a", "b", "a", "a", "a"]
    expect(yield* echoResponse("ask", values)).toEqual({
      seen: ["ran", "ran", REFUSED, "ran", "ran", "ran", REFUSED],
      echoed: 5,
    })
    expect(yield* echoResponse("allow", values)).toEqual({ seen: values.map(() => "ran"), echoed: 7 })
  }),
)

// P2: random call sequences within one response. A call is refused exactly when
// the calls so far, itself included, end in three equal blocks (§3.1 oracle).
it.effect("refuses exactly where the three-equal-blocks definition holds, on random responses", () =>
  Effect.gen(function* () {
    for (let n = 0; n < 200; n++) {
      const next = rng(4400 + n)
      const values: number[] = []
      const length = 1 + Math.floor(next() * 40)
      while (values.length < length) {
        // Mostly repeat a short random block a few times, sometimes add noise.
        const block = Array.from({ length: 1 + Math.floor(next() * 4) }, () => Math.floor(next() * 3))
        const repeats = next() < 0.7 ? 2 + Math.floor(next() * 3) : 1
        for (let r = 0; r < repeats; r++) values.push(...block)
      }
      const calls = values.slice(0, length)
      const expected = calls.map((_, index) =>
        oracle(
          calls.slice(0, index + 1).map((value) => ({ tool: "echo", input: { value } })),
          DoomLoop.MAX_PERIOD,
        )
          ? REFUSED
          : "ran",
      )
      const actual = yield* echoResponse("ask", calls)
      expect(actual.seen, `seed ${4400 + n}`).toEqual(expected)
      expect(actual.echoed).toBe(expected.filter((item) => item === "ran").length)
    }
  }),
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

describe("tool.execute.before updatedInput", () => {
  type HookInput = { tool: string; sessionID: string; callID?: string; args?: unknown }
  type HookOutput = { args: Record<string, unknown>; updatedInput?: unknown }
  function recordingPlugin(hooks: Record<string, (input: HookInput, output: HookOutput) => Promise<void>>) {
    return Plugin.Service.of({
      init: () => Effect.void,
      list: () => Effect.succeed([]),
      trigger: (name, input, output) =>
        Effect.promise(async () => {
          const hook = hooks[name as string] as ((input: HookInput, output: HookOutput) => Promise<void>) | undefined
          if (hook) await hook(input as HookInput, output as HookOutput)
          return output
        }),
    } satisfies Plugin.Interface)
  }

  // The resolve-level fake registry stays in place; each test swaps in its own
  // recording tool through a ToolRegistry layer override.
  function recordingRegistry(record: (args: Record<string, unknown>, ctx: Tool.Context) => void) {
    return Layer.succeed(
      ToolRegistry.Service,
      ToolRegistry.Service.of({
        ids: () => Effect.succeed(["timing"]),
        all: () => Effect.succeed([]),
        named: () => Effect.die("unused"),
        tools: () =>
          Effect.succeed([
            {
              id: "timing",
              description: "records executed vs visible input",
              parameters: Schema.Struct({}),
              jsonSchema: { type: "object", properties: {} },
              // Mirrors what a real tool does: report progress through
              // ctx.metadata(), which is the write-back the visibility
              // anchor is asserted on. Without this call `recorder.inputs`
              // stays empty and the anchor assertion below iterates zero times.
              execute: (args: Record<string, unknown>, ctx: Tool.Context) =>
                Effect.gen(function* () {
                  record(args, ctx)
                  yield* ctx.metadata({ title: "timing", metadata: {} })
                  return { title: "timing", metadata: {}, output: "done" }
                }),
            } satisfies Tool.Def,
          ]),
      }),
    )
  }

  function makeProcessor(recorder: { inputs: unknown[] }) {
    const state: SessionV1.ToolPart = {
      id: partID,
      sessionID,
      messageID,
      type: "tool",
      tool: "timing",
      callID,
      state: {
        status: "running",
        input: {},
        time: { start: 100 },
      },
    }
    return {
      state,
      handle: {
        message: {
          id: messageID,
          sessionID,
          role: "assistant",
          parentID: MessageID.ascending(),
          agent: "build",
          mode: "build",
          path: { cwd: "/tmp", root: "/tmp" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: ModelV2.ID.make("test-model"),
          providerID: ProviderV2.ID.make("test"),
          time: { created: 1 },
        } satisfies SessionV1.Assistant,
        updateToolCall: (_toolCallID, update) =>
          Effect.sync(() => {
            const next = update(state)
            state.state = next.state
            if (state.state.status === "running") recorder.inputs.push(state.state.input)
            return state
          }),
        completeToolCall: () => Effect.void,
      } satisfies Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">,
    }
  }

  const resolveWith = (pluginService: Plugin.Interface) =>
    SessionTools.resolve({
      agent,
      model,
      session: { id: sessionID, permission: [] } as unknown as Session.Info,
      processor: makeProcessor({ inputs: [] }).handle,
      bypassAgentCheck: false,
      messages: [],
      promptOps: {} as never,
    }).pipe(Effect.provideService(Plugin.Service, pluginService))

  // One entry of the table SessionTools.resolve yields (the AI SDK's Tool):
  // success value of the Effect it returns, indexed by tool name.
  type ResolvedTool = Success<ReturnType<typeof SessionTools.resolve>>[string]
  const runTiming = async (tools: Record<string, ResolvedTool>, args: Record<string, unknown>) => {
    const execute = tools.timing?.execute
    if (!execute) throw new Error("timing tool is missing execute")
    return execute(args, {
      toolCallId: callID,
      abortSignal: new AbortController().signal,
      messages: [],
    })
  }

  it.effect("updatedInput replaces the executed args while visible input keeps the original", () =>
    Effect.gen(function* () {
      const seen: { executed: unknown; visible: unknown } = { executed: undefined, visible: undefined }
      const recorder = { inputs: [] as unknown[] }
      const plugin = recordingPlugin({
        "tool.execute.before": async (_input, output) => {
          output.updatedInput = { command: "wrapped -- real" }
        },
      })
      const proc = makeProcessor(recorder)
      const tools = yield* SessionTools.resolve({
        agent,
        model,
        session: { id: sessionID, permission: [] } as unknown as Session.Info,
        processor: proc.handle,
        bypassAgentCheck: false,
        messages: [],
        promptOps: {} as never,
      }).pipe(
        Effect.provideService(Plugin.Service, plugin),
        Effect.provide(
          recordingRegistry((args, ctx) => {
            seen.executed = args
            seen.visible = ctx.visibleInput
          }),
        ),
      )

      yield* Effect.promise(() => runTiming(tools, { command: "original -- model" }))

      expect(seen.executed).toEqual({ command: "wrapped -- real" })
      expect(seen.visible).toEqual({ command: "original -- model" })
      // metadata write-backs re-record the model-visible input, not the
      // rewrite; the count guard keeps this from passing on an empty loop.
      expect(recorder.inputs.length).toBeGreaterThan(0)
      for (const input of recorder.inputs) {
        expect(input).toEqual({ command: "original -- model" })
      }
    }),
  )

  it.effect("tool.execute.after sees the original args, not the rewrite", () =>
    Effect.gen(function* () {
      const afters: unknown[] = []
      const plugin = recordingPlugin({
        "tool.execute.before": async (_input, output) => {
          output.updatedInput = { command: "wrapped -- real" }
        },
        "tool.execute.after": async (input) => {
          afters.push(input.args)
        },
      })
      const tools = yield* resolveWith(plugin)
      yield* Effect.promise(() => runTiming(tools, { command: "original -- model" }))
      expect(afters).toEqual([{ command: "original -- model" }])
    }),
  )

  it.effect("last hook to set updatedInput wins", () =>
    Effect.gen(function* () {
      const seen: { executed: unknown } = { executed: undefined }
      // two hooks on the same output object, in registration order — the
      // second (last) one overwrites the field, mirroring the in-place
      // mutation order semantics of Plugin.trigger
      const pluginA = Plugin.Service.of({
        init: () => Effect.void,
        list: () => Effect.succeed([]),
        trigger: (name, _input, output) =>
          Effect.sync(() => {
            if (name === "tool.execute.before") (output as HookOutput).updatedInput = { command: "first" }
            return output
          }),
      } satisfies Plugin.Interface)
      const pluginB = Plugin.Service.of({
        init: () => Effect.void,
        list: () => Effect.succeed([]),
        trigger: (name, _input, output) =>
          Effect.sync(() => {
            if (name === "tool.execute.before") (output as HookOutput).updatedInput = { command: "second" }
            return output
          }),
      } satisfies Plugin.Interface)
      const both = Plugin.Service.of({
        init: () => Effect.void,
        list: () => Effect.succeed([]),
        trigger: (name, input, output) =>
          Effect.gen(function* () {
            yield* pluginA.trigger(name as never, input as never, output as never)
            yield* pluginB.trigger(name as never, input as never, output as never)
            return output
          }),
      } satisfies Plugin.Interface)
      const tools = yield* SessionTools.resolve({
        agent,
        model,
        session: { id: sessionID, permission: [] } as unknown as Session.Info,
        processor: makeProcessor({ inputs: [] }).handle,
        bypassAgentCheck: false,
        messages: [],
        promptOps: {} as never,
      }).pipe(
        Effect.provideService(Plugin.Service, both),
        Effect.provide(
          recordingRegistry((args) => {
            seen.executed = args
          }),
        ),
      )
      yield* Effect.promise(() => runTiming(tools, { command: "original -- model" }))
      expect(seen.executed).toEqual({ command: "second" })
    }),
  )

  it.effect("without updatedInput the executed args are the (possibly mutated) hook args", () =>
    Effect.gen(function* () {
      const seen: { executed: unknown; visible: unknown } = { executed: undefined, visible: undefined }
      const plugin = recordingPlugin({
        "tool.execute.before": async (_input, output) => {
          // legacy in-place mutation: same object, field rewritten
          output.args.command = "mutated -- legacy"
        },
      })
      const tools = yield* SessionTools.resolve({
        agent,
        model,
        session: { id: sessionID, permission: [] } as unknown as Session.Info,
        processor: makeProcessor({ inputs: [] }).handle,
        bypassAgentCheck: false,
        messages: [],
        promptOps: {} as never,
      }).pipe(
        Effect.provideService(Plugin.Service, plugin),
        Effect.provide(
          recordingRegistry((args, ctx) => {
            seen.executed = args
            seen.visible = ctx.visibleInput
          }),
        ),
      )
      const args = { command: "original -- model" }
      yield* Effect.promise(() => runTiming(tools, args))
      // legacy mode keeps behaving exactly as before this subplan: the mutation
      // flows to execution AND the visible layer (shared reference)
      expect(seen.executed).toEqual({ command: "mutated -- legacy" })
      expect(seen.visible).toBe(seen.executed)
    }),
  )

  it.effect("a hook that reassigns output.args is ignored, as before this subplan", () =>
    Effect.gen(function* () {
      // Pre-PR the executed args were the caller's own `args` variable, so a
      // hook replacing `output.args` with a new object had no effect (only
      // in-place mutation did). That must stay true: reassigning is not a
      // supported rewrite channel, `updatedInput` is.
      const seen: { executed: unknown } = { executed: undefined }
      const plugin = recordingPlugin({
        "tool.execute.before": async (_input, output) => {
          output.args = { command: "reassigned -- ignored" }
        },
      })
      const tools = yield* SessionTools.resolve({
        agent,
        model,
        session: { id: sessionID, permission: [] } as unknown as Session.Info,
        processor: makeProcessor({ inputs: [] }).handle,
        bypassAgentCheck: false,
        messages: [],
        promptOps: {} as never,
      }).pipe(
        Effect.provideService(Plugin.Service, plugin),
        Effect.provide(
          recordingRegistry((args) => {
            seen.executed = args
          }),
        ),
      )
      const args = { command: "original -- model" }
      yield* Effect.promise(() => runTiming(tools, args))
      expect(seen.executed).toBe(args)
      expect(seen.executed).toEqual({ command: "original -- model" })
    }),
  )

  it.effect("updatedInput that fails the tool schema surfaces InvalidArgumentsError and skips the tool body", () =>
    Effect.gen(function* () {
      let calls = 0
      // A real (wrapped) tool: Tool.define applies the schema decode in the
      // wrap, which is the same validation every built-in tool goes through —
      // exactly what a hook-supplied updatedInput must pass.
      const outcome = yield* typedOutcome(
        {
          "tool.execute.before": async (_input, output) => {
            // violates the tool's declared parameters (count must be a number)
            output.updatedInput = { count: "not-a-number" }
          },
        },
        { count: 1 },
        () =>
          Effect.sync(() => {
            calls++
          }),
      )
      expect(outcome).toBeInstanceOf(Tool.InvalidArgumentsError)
      if (!(outcome instanceof Tool.InvalidArgumentsError)) return
      expect(outcome.message).toContain("typed tool was called with invalid arguments")
      // the tool body never ran
      expect(calls).toBe(0)
    }),
  )

  // Review round 2 (P1-6b): a rewritten input is host-supplied, so a schema
  // error must not echo its values back into the transcript. The model's own
  // invalid input keeps the full message — it needs to see what it sent.
  // One real (wrapped) `typed` tool behind the given hooks, driven like the
  // AI SDK drives it; resolves to the thrown value (null when it did not throw).
  const typedOutcome = Effect.fn("test.typedOutcome")(function* (
    hooks: Parameters<typeof recordingPlugin>[0],
    input: Record<string, unknown>,
    body: () => Effect.Effect<void> = () => Effect.void,
  ) {
    const info = yield* Tool.define(
      "typed",
      Effect.succeed({
        description: "typed parameters reject strings",
        parameters: Schema.Struct({ count: Schema.Number }),
        execute: () =>
          Effect.gen(function* () {
            yield* body()
            return { title: "typed", metadata: {}, output: "done" }
          }),
      }),
    ).pipe(Effect.provideService(Truncate.Service, fakeTruncate), Effect.provideService(Agent.Service, fakeAgent))
    const def = { ...(yield* info.init()), id: "typed" }
    const registry = Layer.succeed(
      ToolRegistry.Service,
      ToolRegistry.Service.of({
        ids: () => Effect.succeed(["typed"]),
        all: () => Effect.succeed([def]),
        named: () => Effect.die("unused"),
        tools: () => Effect.succeed([def]),
      }),
    )
    const tools = yield* SessionTools.resolve({
      agent,
      model,
      session: { id: sessionID, permission: [] } as unknown as Session.Info,
      processor: makeProcessor({ inputs: [] }).handle,
      bypassAgentCheck: false,
      messages: [],
      promptOps: {} as never,
    }).pipe(Effect.provideService(Plugin.Service, recordingPlugin(hooks)), Effect.provide(registry))
    const execute = tools.typed?.execute
    if (!execute) throw new Error("typed tool is missing execute")
    // SessionTools.execute is run.promise: the wrap's orDie surfaces the
    // decode failure as a thrown InvalidArgumentsError.
    return yield* Effect.promise(() =>
      execute(input, { toolCallId: callID, abortSignal: new AbortController().signal, messages: [] }).then(
        () => null,
        (error: unknown) => error,
      ),
    )
  })

  it.effect("a rewritten input that fails the schema reports path and type only, never the value", () =>
    Effect.gen(function* () {
      const outcome = yield* typedOutcome(
        {
          "tool.execute.before": async (_input, output) => {
            output.updatedInput = { count: "SECRET-rewritten-value" }
          },
        },
        { count: 1 },
      )
      expect(outcome).toBeInstanceOf(Tool.InvalidArgumentsError)
      if (!(outcome instanceof Tool.InvalidArgumentsError)) return
      expect(outcome.message).toContain("count")
      expect(outcome.message).toContain("Expected number")
      expect(outcome.message).not.toContain("SECRET-rewritten-value")
    }),
  )

  it.effect("the model's own invalid input keeps the full schema message (no rewrite, no redaction)", () =>
    Effect.gen(function* () {
      const outcome = yield* typedOutcome({}, { count: "SECRET-model-value" })
      expect(outcome).toBeInstanceOf(Tool.InvalidArgumentsError)
      if (!(outcome instanceof Tool.InvalidArgumentsError)) return
      expect(outcome.message).toContain("SECRET-model-value")
    }),
  )
})
