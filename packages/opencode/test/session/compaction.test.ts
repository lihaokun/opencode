import { Agent } from "@/agent/agent"
import { afterEach, describe, expect, mock, test } from "bun:test"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { TestLLMServer } from "../lib/llm-server"
import { requestInDirectory, httpApiLayer } from "../server/httpapi-layer"
import { testProviderConfig } from "../lib/test-provider"
import { EventV2Bridge } from "@/event-v2-bridge"
import { FastCheck } from "effect/testing"
import { APICallError } from "ai"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Logger, Schema } from "effect"
import * as Stream from "effect/Stream"
import { Skill } from "@/skill"
import { Config } from "@/config/config"
import { LLM } from "../../src/session/llm"
import { SessionCompaction } from "../../src/session/compaction"
import { usable } from "../../src/session/overflow"
import { Token } from "@/util/token"
import { Plugin } from "../../src/plugin"
import { provideTmpdirInstance, TestInstance } from "../fixture/fixture"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { RESTORATION_SENTINEL, SessionRestoration } from "../../src/session/restoration"

import { Provider } from "@/provider/provider"
import * as SessionProcessorModule from "../../src/session/processor"
import { ProviderTest } from "../fake/provider"
import { testEffect } from "../lib/effect"
import path from "path"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { TestConfig } from "../fixture/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LLMEvent, Usage } from "@opencode-ai/llm"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"

import {
  COMPACTION_CANDIDATE_VERDICTS,
  COMPACTION_RECOVERY_MODES,
  COMPACTION_EXHAUSTED_REASONS,
  FAILED_ASSISTANT_TEXT_MAX_CHARS,
  estimateMessages,
  MAX_OVERFLOW_SHRINKS_PER_CHUNK,
  MAX_TOTAL_CHUNKS_PER_MARKER,
  UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS,
} from "../../src/session/summary-budget"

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

const usage = (input: ConstructorParameters<typeof Usage>[0]) => new Usage(input)

const basicUsage = () => usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 })

afterEach(() => {
  mock.restore()
})

function createModel(opts: {
  context: number
  output: number
  input?: number
  cost?: Provider.Model["cost"]
  npm?: string
}): Provider.Model {
  return {
    id: "test-model",
    providerID: "test",
    name: "Test",
    limit: {
      context: opts.context,
      input: opts.input,
      output: opts.output,
    },
    cost: opts.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    capabilities: {
      toolcall: true,
      attachment: false,
      reasoning: false,
      temperature: true,
      input: { text: true, image: false, audio: false, video: false },
      output: { text: true, image: false, audio: false, video: false },
    },
    api: { npm: opts.npm ?? "@ai-sdk/anthropic" },
    options: {},
  } as Provider.Model
}

const wide = () => ProviderTest.fake({ model: createModel({ context: 100_000, output: 32_000 }) })

function createUserMessage(sessionID: SessionID, text: string) {
  return Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    const msg = yield* ssn.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID,
      agent: "build",
      model: ref,
      time: { created: Date.now() },
    })
    yield* ssn.updatePart({
      id: PartID.ascending(),
      messageID: msg.id,
      sessionID,
      type: "text",
      text,
    })
    return msg
  })
}

function createAssistantMessage(sessionID: SessionID, parentID: MessageID, root: string) {
  return SessionNs.Service.use((ssn) =>
    ssn.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      sessionID,
      mode: "build",
      agent: "build",
      path: { cwd: root, root },
      cost: 0,
      tokens: {
        output: 0,
        input: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      modelID: ref.modelID,
      providerID: ref.providerID,
      parentID,
      time: { created: Date.now() },
      finish: "end_turn",
    }),
  )
}

function createSummaryAssistantMessage(sessionID: SessionID, parentID: MessageID, root: string, text: string) {
  return SessionNs.Service.use((ssn) =>
    Effect.gen(function* () {
      const msg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        sessionID,
        mode: "compaction",
        agent: "compaction",
        path: { cwd: root, root },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: ref.modelID,
        providerID: ref.providerID,
        parentID,
        summary: true,
        time: { created: Date.now() },
        finish: "end_turn",
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID,
        type: "text",
        text,
      })
      return msg
    }),
  )
}

function createCompactionMarker(sessionID: SessionID) {
  return SessionNs.Service.use((ssn) =>
    Effect.gen(function* () {
      const msg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: ref,
        sessionID,
        agent: "build",
        time: { created: Date.now() },
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: false,
      })
    }),
  )
}

function fake(
  input: Parameters<SessionProcessorModule.SessionProcessor.Interface["create"]>[0],
  result: "continue" | "compact",
) {
  const msg = input.assistantMessage
  return {
    get message() {
      return msg
    },
    updateToolCall: Effect.fn("TestSessionProcessor.updateToolCall")(() => Effect.succeed(undefined)),
    completeToolCall: Effect.fn("TestSessionProcessor.completeToolCall")(() => Effect.void),
    process: Effect.fn("TestSessionProcessor.process")(() => Effect.succeed(result)),
  } satisfies SessionProcessorModule.SessionProcessor.Handle
}

function processorLayer(result: "continue" | "compact") {
  return Layer.succeed(
    SessionProcessorModule.SessionProcessor.Service,
    SessionProcessorModule.SessionProcessor.Service.of({
      create: Effect.fn("TestSessionProcessor.create")((input) => Effect.succeed(fake(input, result))),
    }),
  )
}

function cfg(compaction?: ConfigV1.Info["compaction"]) {
  const base = Schema.decodeUnknownSync(ConfigV1.Info)({}) as ConfigV1.Info
  return Layer.succeed(Config.Service, TestConfig.make({ get: () => Effect.succeed({ ...base, compaction }) }))
}

const defaultProvider = wide()
const compactionTestNode = LayerNode.group([
  SessionCompaction.node,
  SessionNs.node,
  SessionProjector.node,
  Database.node,
  EventV2Bridge.node,
  CrossSpawnSpawner.node,
])
const env = AppNodeBuilder.build(compactionTestNode, [
  [Provider.node, defaultProvider.layer],
  [SessionProcessorModule.SessionProcessor.node, processorLayer("continue")],
  [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
])

const it = testEffect(env)

const compactionEnv = AppNodeBuilder.build(
  LayerNode.group([
    Agent.node,
    SessionNs.node,
    SessionProjector.node,
    Database.node,
    EventV2Bridge.node,
    CrossSpawnSpawner.node,
    FSUtil.node,
  ]),
)
const itCompaction = testEffect(compactionEnv)

type CompactionProcessOptions = {
  result?: "continue" | "compact"
  llm?: Layer.Layer<LLM.Service>
  plugin?: Layer.Layer<Plugin.Service>
  provider?: ReturnType<typeof wide>
  config?: Layer.Layer<Config.Service>
}

function withCompaction(options?: CompactionProcessOptions) {
  return Effect.provide(compactionProcessLayer(options))
}

function compactionProcessLayer(options?: CompactionProcessOptions) {
  const replacements: LayerNode.Replacements = [
    [Provider.node, (options?.provider ?? wide()).layer],
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })],
    [SessionSummary.node, summary],
  ]
  if (!options?.llm) {
    return AppNodeBuilder.build(compactionTestNode, [
      ...replacements,
      [SessionProcessorModule.SessionProcessor.node, processorLayer(options?.result ?? "continue")],
      ...(options?.plugin ? ([[Plugin.node, options.plugin]] as const) : []),
      ...(options?.config ? ([[Config.node, options.config]] as const) : []),
    ])
  }
  return AppNodeBuilder.build(compactionTestNode, [
    ...replacements,
    [LLM.node, options.llm],
    ...(options?.plugin ? ([[Plugin.node, options.plugin]] as const) : []),
    ...(options?.config ? ([[Config.node, options.config]] as const) : []),
  ])
}

function createSummaryCompaction(sessionID: SessionID) {
  return SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto: false })
}

function retainedCount(sessionID: SessionID) {
  return SessionNs.use.messages({ sessionID }).pipe(
    Effect.map((messages) => {
      const info = messages.findLast((row) => row.info.role === "assistant" && row.info.summary)?.info
      return info?.role === "assistant" ? info.n : undefined
    }),
  )
}

function llm(fallback?: (input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown>) {
  const queue: Array<
    Stream.Stream<LLMEvent, unknown> | ((input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown>)
  > = []
  const streamBatches: LLM.Interface["streamBatches"] = (input) => {
    const item = queue.shift() ?? fallback ?? Stream.empty
    const stream = typeof item === "function" ? item(input) : item
    return stream.pipe(Stream.mapEffect((event) => Effect.succeed([event])))
  }

  return {
    push(stream: Stream.Stream<LLMEvent, unknown> | ((input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown>)) {
      queue.push(stream)
    },
    llmLayer: Layer.succeed(
      LLM.Service,
      LLM.Service.of({
        preparePayload: (input) =>
          Effect.succeed({ system: input.system, messages: input.messages, tools: input.tools }),
        streamBatches,
        stream: (input) => streamBatches(input).pipe(Stream.flatMap((batch) => Stream.fromIterable(batch))),
      }),
    ),
  }
}

function reply(
  text: string,
  capture?: (input: LLM.StreamInput) => void,
): (input: LLM.StreamInput) => Stream.Stream<LLMEvent, unknown> {
  return (input) => {
    capture?.(input)
    return Stream.make(
      LLMEvent.textStart({ id: "txt-0" }),
      LLMEvent.textDelta({ id: "txt-0", text }),
      LLMEvent.textEnd({ id: "txt-0" }),
      LLMEvent.stepFinish({
        index: 0,
        reason: "stop",
        usage: basicUsage(),
      }),
      LLMEvent.finish({
        reason: "stop",
        usage: basicUsage(),
      }),
    )
  }
}

function plugin(ready: Deferred.Deferred<void>) {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) => {
      if (name !== "experimental.session.compacting") return Effect.succeed(output)
      return Effect.sync(() => Deferred.doneUnsafe(ready, Effect.void)).pipe(
        Effect.andThen(Effect.never),
        Effect.as(output),
      )
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

function autocontinue(enabled: boolean) {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) => {
      if (name !== "experimental.compaction.autocontinue") return Effect.succeed(output)
      return Effect.sync(() => {
        ;(output as { enabled: boolean }).enabled = enabled
        return output
      })
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

describe("session.compaction.usable", () => {
  const config: ConfigV1.Info = {}

  test("reserves the full core output envelope when the model has no input limit", () => {
    const model = createModel({ context: 400_000, output: 128_000 })
    model.capabilities.reasoning = true

    expect(usable({ cfg: config, model })).toBe(272_000)
  })

  test("keeps the 20k reservation ceiling when the model has an input limit", () => {
    const model = createModel({ context: 400_000, input: 272_000, output: 128_000 })
    model.capabilities.reasoning = true

    expect(usable({ cfg: config, model })).toBe(252_000)
  })

  test("uses the explicit output cap in the no-input-limit reservation", () => {
    const model = createModel({ context: 400_000, output: 128_000 })
    model.capabilities.reasoning = true

    expect(usable({ cfg: config, model, outputTokenMax: 64_000 })).toBe(336_000)
  })

  test("falls back to the compaction buffer when the output limit is unknown (#98)", () => {
    // Unknown output: no fabricated envelope — the bounded local buffer is the
    // preflight reserve on both branches.
    const noInput = createModel({ context: 400_000, output: 0 })
    noInput.capabilities.reasoning = true
    expect(usable({ cfg: config, model: noInput })).toBe(380_000)

    const withInput = createModel({ context: 400_000, input: 272_000, output: 0 })
    withInput.capabilities.reasoning = true
    expect(usable({ cfg: config, model: withInput })).toBe(252_000)
  })

  // Catalog convention for "no separate output cap": output === context (297
  // non-reasoning models such as kimi-k2/mistral-large, plus the reasoning
  // models that were already collapsed before #98). Reserving the whole
  // window made usable() 0, so willOverflow was true on the first turn and
  // the session aborted — the reserve falls back to half the window.
  test("keeps half the window usable when the output limit spans the whole context (#105)", () => {
    const nonReasoning = createModel({ context: 128_000, output: 128_000 })
    expect(usable({ cfg: config, model: nonReasoning })).toBe(108_000)

    const reasoning = createModel({ context: 128_000, output: 128_000 })
    reasoning.capabilities.reasoning = true
    expect(usable({ cfg: config, model: reasoning })).toBe(108_000)

    const over = createModel({ context: 100_000, output: 200_000 })
    expect(usable({ cfg: config, model: over })).toBe(80_000)
  })

  test("caps the fallback reserve at half of a small context (#105)", () => {
    // 20k would exceed the window; half leaves a usable budget instead of 0.
    expect(usable({ cfg: config, model: createModel({ context: 8_000, output: 0 }) })).toBe(4_000)
    expect(usable({ cfg: config, model: createModel({ context: 480, output: 480 }) })).toBe(240)
  })

  test("treats a non-positive output limit as unknown (#105)", () => {
    expect(usable({ cfg: config, model: createModel({ context: 128_000, output: -1 }) })).toBe(108_000)
  })

  test("keeps the explicit output cap in the input-limit reservation (#105)", () => {
    // Regression: decoupling the reserve from maxOutputTokens dropped the
    // override, so a 15k input window with a 32k output limit and a 4k cap
    // reserved 20k and collapsed usable to 0.
    const model = createModel({ context: 64_000, input: 15_000, output: 32_000 })
    expect(usable({ cfg: config, model, outputTokenMax: 4_096 })).toBe(10_904)

    const unknown = createModel({ context: 64_000, input: 15_000, output: 0 })
    expect(usable({ cfg: config, model: unknown, outputTokenMax: 4_096 })).toBe(10_904)
  })

  test("an explicit compaction.reserved wins over every derived reserve (#105)", () => {
    const cfg: ConfigV1.Info = { compaction: { reserved: 5_000 } }
    expect(usable({ cfg, model: createModel({ context: 128_000, output: 128_000 }) })).toBe(123_000)
    expect(usable({ cfg, model: createModel({ context: 8_000, output: 0 }) })).toBe(3_000)
  })
})

function compactionContext(context: string) {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) => {
      if (name !== "experimental.session.compacting") return Effect.succeed(output)
      return Effect.sync(() => {
        ;(output as { context: string[] }).context.push(context)
        return output
      })
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

describe("session.compaction.isOverflow", () => {
  it.live(
    "returns true when token count exceeds usable context",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 100_000, output: 32_000 })
        const tokens = { input: 75_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(true)
      }),
    ),
  )

  it.live(
    "returns false when token count within usable context",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 200_000, output: 32_000 })
        const tokens = { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
      }),
    ),
  )

  it.live(
    "includes cache.read in token count",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 100_000, output: 32_000 })
        const tokens = { input: 60_000, output: 10_000, reasoning: 0, cache: { read: 10_000, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(true)
      }),
    ),
  )

  it.live(
    "respects input limit for input caps",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 400_000, input: 272_000, output: 128_000 })
        const tokens = { input: 271_000, output: 1_000, reasoning: 0, cache: { read: 2_000, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(true)
      }),
    ),
  )

  it.live(
    "returns false when input/output are within input caps",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 400_000, input: 272_000, output: 128_000 })
        const tokens = { input: 200_000, output: 20_000, reasoning: 0, cache: { read: 10_000, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
      }),
    ),
  )

  it.live(
    "returns false when output within limit with input caps",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 200_000, input: 120_000, output: 10_000 })
        const tokens = { input: 50_000, output: 9_999, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
      }),
    ),
  )

  // ─── Bug reproduction tests ───────────────────────────────────────────
  // These tests demonstrate that when limit.input is set, isOverflow()
  // does not subtract any headroom for the next model response. This means
  // compaction only triggers AFTER we've already consumed the full input
  // budget, leaving zero room for the next API call's output tokens.
  //
  // Compare: without limit.input, usable = context - output (reserves space).
  // With limit.input, usable = limit.input (reserves nothing).
  //
  // Related issues: #10634, #8089, #11086, #12621
  // Open PRs: #6875, #12924

  it.live(
    "BUG: no headroom when limit.input is set — compaction should trigger near boundary but does not",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        // Simulate Claude with prompt caching: input limit = 200K, output limit = 32K
        const model = createModel({ context: 200_000, input: 200_000, output: 32_000 })

        // We've used 198K tokens total. Only 2K under the input limit.
        // On the next turn, the full conversation (198K) becomes input,
        // plus the model needs room to generate output — this WILL overflow.
        const tokens = { input: 180_000, output: 15_000, reasoning: 0, cache: { read: 3_000, write: 0 } }
        // count = 180K + 3K + 15K = 198K
        // usable = limit.input = 200K (no output subtracted!)
        // 198K > 200K = false → no compaction triggered

        // WITHOUT limit.input: usable = 200K - 32K = 168K, and 198K > 168K = true ✓
        // WITH limit.input: usable = 200K, and 198K > 200K = false ✗

        // With 198K used and only 2K headroom, the next turn will overflow.
        // Compaction MUST trigger here.
        expect(yield* compact.isOverflow({ tokens, model })).toBe(true)
      }),
    ),
  )

  it.live(
    "BUG: without limit.input, same token count correctly triggers compaction",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        // Same model but without limit.input — uses context - output instead
        const model = createModel({ context: 200_000, output: 32_000 })

        // Same token usage as above
        const tokens = { input: 180_000, output: 15_000, reasoning: 0, cache: { read: 3_000, write: 0 } }
        // count = 198K
        // usable = context - output = 200K - 32K = 168K
        // 198K > 168K = true → compaction correctly triggered

        const result = yield* compact.isOverflow({ tokens, model })
        expect(result).toBe(true) // ← Correct: headroom is reserved
      }),
    ),
  )

  it.live(
    "BUG: asymmetry — limit.input model allows 30K more usage before compaction than equivalent model without it",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        // Two models with identical context/output limits, differing only in limit.input
        const withInputLimit = createModel({ context: 200_000, input: 200_000, output: 32_000 })
        const withoutInputLimit = createModel({ context: 200_000, output: 32_000 })

        // 170K total tokens — well above context-output (168K) but below input limit (200K)
        const tokens = { input: 166_000, output: 10_000, reasoning: 0, cache: { read: 5_000, write: 0 } }

        const withLimit = yield* compact.isOverflow({ tokens, model: withInputLimit })
        const withoutLimit = yield* compact.isOverflow({ tokens, model: withoutInputLimit })

        // Both models have identical real capacity — they should agree:
        expect(withLimit).toBe(true) // should compact (170K leaves no room for 32K output)
        expect(withoutLimit).toBe(true) // correctly compacts (170K > 168K)
      }),
    ),
  )

  it.live(
    "returns false when model context limit is 0",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 0, output: 32_000 })
        const tokens = { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
      }),
    ),
  )

  it.live(
    "returns false when compaction.auto is disabled",
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const model = createModel({ context: 100_000, output: 32_000 })
          const tokens = { input: 75_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
          expect(yield* compact.isOverflow({ tokens, model })).toBe(false)
        }),
      {
        config: {
          compaction: { auto: false },
        },
      },
    ),
  )
})

describe("session.compaction.willOverflow", () => {
  const bigText = "x".repeat(400_000)

  it.live(
    "returns true when the assembled payload exceeds usable context (regression #12)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 100_000, output: 32_000 })
        expect(
          yield* compact.willOverflow({
            system: ["you are helpful"],
            messages: [{ role: "user", content: bigText }],
            tools: {},
            model,
          }),
        ).toBe(true)
      }),
    ),
  )

  it.live(
    "returns true when system context alone exceeds usable context",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 100_000, output: 32_000 })
        expect(
          yield* compact.willOverflow({
            system: [bigText],
            messages: [{ role: "user", content: "hi" }],
            tools: {},
            model,
          }),
        ).toBe(true)
      }),
    ),
  )

  it.live(
    "returns true when tool definitions alone exceed usable context",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 100_000, output: 32_000 })
        expect(
          yield* compact.willOverflow({
            system: [],
            messages: [{ role: "user", content: "hi" }],
            tools: {
              oversized: {
                description: bigText,
                inputSchema: { type: "object", properties: {} },
              },
            },
            model,
          }),
        ).toBe(true)
      }),
    ),
  )

  it.live(
    "returns false when the assembled payload is within usable context",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 100_000, output: 32_000 })
        expect(
          yield* compact.willOverflow({
            system: ["you are helpful"],
            messages: [{ role: "user", content: "hi" }],
            tools: {},
            model,
          }),
        ).toBe(false)
      }),
    ),
  )

  it.live(
    "returns false when model context limit is 0",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const model = createModel({ context: 0, output: 32_000 })
        expect(
          yield* compact.willOverflow({
            system: [],
            messages: [{ role: "user", content: bigText }],
            tools: {},
            model,
          }),
        ).toBe(false)
      }),
    ),
  )

  it.live(
    "returns false when compaction.auto is disabled",
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const model = createModel({ context: 100_000, output: 32_000 })
          expect(
            yield* compact.willOverflow({
              system: [],
              messages: [{ role: "user", content: bigText }],
              tools: {},
              model,
            }),
          ).toBe(false)
        }),
      {
        config: {
          compaction: { auto: false },
        },
      },
    ),
  )
})

describe("session.compaction.create", () => {
  it.live(
    "creates a compaction user message and part",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service

        const info = yield* ssn.create({})

        yield* compact.create({
          sessionID: info.id,
          agent: "build",
          model: ref,
          auto: true,
          overflow: true,
        })

        const msgs = yield* ssn.messages({ sessionID: info.id })
        expect(msgs).toHaveLength(1)
        expect(msgs[0].info.role).toBe("user")
        expect(msgs[0].parts).toHaveLength(1)
        expect(msgs[0].parts[0]).toMatchObject({
          type: "compaction",
          auto: true,
          overflow: true,
        })
      }),
    ),
  )

  it.live.skip(
    "projects a compaction message to v2 (v2 projector disabled)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})

        yield* compact.create({
          sessionID: info.id,
          agent: "build",
          model: ref,
          auto: true,
          overflow: true,
        })

        const v2 = yield* SessionV2.Service.use((svc) => svc.messages({ sessionID: info.id })).pipe(
          Effect.provide(AppNodeBuilder.build(SessionV2.node, [[SessionExecution.node, SessionExecution.noopLayer]])),
        )
        expect(v2.at(-1)).toMatchObject({
          type: "compaction",
          reason: "auto",
          summary: "",
        })
      }),
    ),
  )
})

describe("session.compaction.prune", () => {
  it.live(
    "T7 prune crosses failed and unfinished summaries to compact old completed tool output",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const a =
            yield*
            ssn.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: info.id,
              agent: "build",
              model: ref,
              time: { created: Date.now() },
            })
          yield*
            ssn.updatePart({
              id: PartID.ascending(),
              messageID: a.id,
              sessionID: info.id,
              type: "text",
              text: "first",
            })
          const b: SessionV1.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: {
              output: 0,
              input: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: a.id,
            time: { created: Date.now() },
            finish: "end_turn",
          }
          yield* ssn.updateMessage(b)
          yield*
            ssn.updatePart({
              id: PartID.ascending(),
              messageID: b.id,
              sessionID: info.id,
              type: "tool",
              callID: crypto.randomUUID(),
              tool: "bash",
              state: {
                status: "completed",
                input: {},
                output: "x".repeat(200_000),
                title: "done",
                metadata: {},
                time: { start: Date.now(), end: Date.now() },
              },
            })
          // A failed or unfinished summary has not consumed any history.
          const failed = yield* createSummaryAssistantMessage(info.id, a.id, dir, "partial")
          yield*
            ssn.updateMessage({ ...failed, finish: "error", error: new SessionV1.OutputLengthError({}).toObject() })
          const pending = yield* createSummaryAssistantMessage(info.id, a.id, dir, "pending")
          yield* ssn.updateMessage({ ...pending, finish: undefined })
          for (const text of ["second", "third"]) {
            const msg =
              yield*
              ssn.updateMessage({
                id: MessageID.ascending(),
                role: "user",
                sessionID: info.id,
                agent: "build",
                model: ref,
                time: { created: Date.now() },
              })
            yield*
              ssn.updatePart({
                id: PartID.ascending(),
                messageID: msg.id,
                sessionID: info.id,
                type: "text",
                text,
              })
          }

          yield* compact.prune({ sessionID: info.id })

          const msgs = yield* ssn.messages({ sessionID: info.id })
          const part = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool")
          expect(part?.type).toBe("tool")
          expect(part?.state.status).toBe("completed")
          if (part?.type === "tool" && part.state.status === "completed") {
            expect(part.state.time.compacted).toBeNumber()
          }
        }),

      {
        config: {
          compaction: { prune: true },
        },
      },
    ),
  )

  it.live(
    "skips protected skill tool output",
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})
        const a = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: info.id,
          agent: "build",
          model: ref,
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: a.id,
          sessionID: info.id,
          type: "text",
          text: "first",
        })
        const b: SessionV1.Assistant = {
          id: MessageID.ascending(),
          role: "assistant",
          sessionID: info.id,
          mode: "build",
          agent: "build",
          path: { cwd: dir, root: dir },
          cost: 0,
          tokens: {
            output: 0,
            input: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          modelID: ref.modelID,
          providerID: ref.providerID,
          parentID: a.id,
          time: { created: Date.now() },
          finish: "end_turn",
        }
        yield* ssn.updateMessage(b)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: b.id,
          sessionID: info.id,
          type: "tool",
          callID: crypto.randomUUID(),
          tool: "skill",
          state: {
            status: "completed",
            input: {},
            output: "x".repeat(200_000),
            title: "done",
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          },
        })
        for (const text of ["second", "third"]) {
          const msg = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: msg.id,
            sessionID: info.id,
            type: "text",
            text,
          })
        }

        yield* compact.prune({ sessionID: info.id })

        const msgs = yield* ssn.messages({ sessionID: info.id })
        const part = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool")
        expect(part?.type).toBe("tool")
        if (part?.type === "tool" && part.state.status === "completed") {
          expect(part.state.time.compacted).toBeUndefined()
        }
      }),
    ),
  )
})

describe("session.compaction.process", () => {
  itCompaction.instance("an in-flight U1 over 25% keeps its tools and U2 while only extra history is capped", () => {
    const stub = llm()
    const calls: string[] = []
    stub.push(reply("older summary", (req) => calls.push(JSON.stringify(req.messages))))
    return Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const dir = (yield* TestInstance).directory
      const chat = yield* sessions.create({})
      const history = yield* Effect.forEach([0, 1, 2, 3, 4, 5, 6, 7], (i) =>
        createUserMessage(chat.id, "old-" + i + "b".repeat(30_000)),
      )
      const u1 = yield* createUserMessage(chat.id, "U1-required-" + "x".repeat(180_000))
      const work = yield* createAssistantMessage(chat.id, u1.id, dir)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: chat.id,
        messageID: work.id,
        type: "tool",
        tool: "glob",
        callID: "completed-work",
        state: {
          status: "completed",
          input: { pattern: "abc" },
          output: "saved tool result",
          metadata: {},
          title: "glob",
          time: { start: 1, end: 2 },
        },
      })
      const u2 = yield* createUserMessage(chat.id, "U2-before-marker")
      const compact = yield* SessionCompaction.Service
      yield* compact.create({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        auto: true,
        overflow: true,
        protectedFrom: u1.id,
      })
      const rows = yield* sessions.messages({ sessionID: chat.id })
      const marker = rows.at(-1)!
      const late = yield* createUserMessage(chat.id, "after-marker")
      expect(
        yield* compact.process({
          parentID: marker.info.id,
          sessionID: chat.id,
          messages: yield* MessageV2.filterCompactedEffect(chat.id),
          auto: true,
          overflow: true,
        }),
      ).toBe("continue")
      expect(calls).toHaveLength(1)
      expect(calls[0]).toContain("old-0")
      for (const text of ["U1-required-", "saved tool result", "U2-before-marker", "after-marker"])
        expect(calls[0]).not.toContain(text)
      const view = yield* MessageV2.filterCompactedEffect(chat.id)
      expect(view[1]?.info).toMatchObject({ summary: true, n: 7 })
      expect(view.slice(2, -1).map((m) => m.info.id)).toEqual([
        ...history.slice(4).map((row) => row.id),
        u1.id,
        work.id,
        u2.id,
        late.id,
      ])
      expect(view.at(-1)?.parts.some((p) => p.type === "text" && p.metadata?.compaction_continue)).toBe(true)
      const stored = yield* sessions.messages({ sessionID: chat.id })
      expect(
        stored.flatMap((m) => m.parts).filter((p) => p.type === "tool" && p.callID === "completed-work"),
      ).toHaveLength(1)
    }).pipe(
      withCompaction({
        llm: stub.llmLayer,
        provider: ProviderTest.fake({ model: createModel({ context: 220000, output: 20000 }) }),
        config: cfg({ tail_turns: 8, preserve_recent_tokens: 100000 }),
      }),
    )
  })

  for (const mode of [
    "recover",
    "reject-again",
    "retention-disabled",
    "sample",
    "foreign-sample",
    "no-sample",
    "cap-below-target",
  ] as const) {
    itCompaction.instance(`summary overflow advances by five-percent stages (${mode})`, () => {
      const stub = llm()
      const generic = mode === "sample" || mode === "foreign-sample" || mode === "no-sample"
      const succeeds = mode !== "reject-again"
      const requests: number[][] = []
      const capture = (input: LLM.StreamInput) => {
        requests.push(
          Array.from(JSON.stringify(input.messages).matchAll(/turn-(\d+)-body/g), (match) => Number(match[1])),
        )
      }
      const reject = (input: LLM.StreamInput) => {
        capture(input)
        return Stream.fail(
          new APICallError({
            message: generic ? "Prompt exceeds max length" : "Prompt exceeds max length: 214000 tokens > 200000",
            url: "https://example.test",
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
          }),
        )
      }
      for (let i = 0; i < 32; i++)
        stub.push((input) => {
          if (mode === "retention-disabled" || mode === "cap-below-target") {
            return JSON.stringify(input.messages).length < 330000
              ? reply("recovered-summary", capture)(input)
              : reject(input)
          }
          return succeeds && i === (generic ? 1 : 2) ? reply("recovered-summary", capture)(input) : reject(input)
        })
      return Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const events = yield* EventV2Bridge.Service
        const chat = yield* sessions.create({})
        const users = yield* Effect.forEach(
          Array.from({ length: 16 }, (_, i) => i),
          (i) => createUserMessage(chat.id, `turn-${i}-body` + "b".repeat(29_999)),
        )
        if (mode === "sample" || mode === "foreign-sample") {
          const anchor = yield* createAssistantMessage(chat.id, users.at(-1)!.id, "/tmp")
          yield* sessions.updateMessage({
            ...anchor,
            modelID: mode === "sample" ? ref.modelID : ModelV2.ID.make("other"),
            tokens: { input: 2000, output: 200_000, reasoning: 90_000, cache: { read: 69_000, write: 1000 } },
          })
          yield* sessions.updateMetadata({
            sessionID: chat.id,
            update: () => ({ summaryBudgetSample: { messageID: anchor.id, estimate: 10000 } }),
          })
        }
        yield* createSummaryCompaction(chat.id)
        const marker = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
        const late = yield* createUserMessage(chat.id, "late worker report")
        const seen: string[] = []
        const off = yield* events.listen((event) =>
          Effect.sync(() => {
            seen.push(event.type)
          }),
        )
        const result = yield* SessionCompaction.use.process({
          sessionID: chat.id,
          parentID: marker.info.id,
          messages: yield* MessageV2.filterCompactedEffect(chat.id),
          auto: false,
        })
        yield* off
        const lengths = requests.map((r) => r.length)
        // Base head holds 15 groups. A 7% gap rounds to 10%, moving 2 groups.
        // The next 15% stage moves 3 cumulatively. Five groups would exceed the
        // 50k total retained-token cap after wire framing.
        const nextHead = mode === "sample" ? 13 : 14
        if (mode === "recover" || generic) expect(lengths).toEqual(generic ? [15, nextHead] : [15, 13, 12])
        if (mode === "reject-again") {
          expect(lengths.slice(0, 3)).toEqual([15, 13, 12])
          expect(lengths.length).toBeGreaterThan(3)
        }
        if (mode === "retention-disabled" || mode === "cap-below-target") {
          expect(lengths[0]).toBe(mode === "retention-disabled" ? 16 : 15)
          expect(lengths.length).toBeGreaterThan(1)
          expect(Math.max(...lengths.slice(-1))).toBeLessThan(lengths[0]!)
        }
        expect(result).toBe(succeeds ? "continue" : "stop")
        expect(seen.filter((t) => t === SessionNs.Event.Error.type)).toHaveLength(succeeds ? 0 : 1)
        const stored = yield* sessions.messages({ sessionID: chat.id })
        expect(stored.filter((m) => m.info.role === "assistant" && m.info.summary)).toHaveLength(1)
        if (succeeds) {
          const projected = yield* MessageV2.filterCompactedEffect(chat.id)
          expect(projected[1]?.info).toMatchObject({ summary: true, parentID: marker.info.id, finish: "stop" })
          expect(
            projected
              .slice(2)
              .filter((m) => m.info.role === "user")
              .map((m) => m.info.id),
          ).toEqual([
            ...users
              .slice(mode === "retention-disabled" ? 16 : mode === "cap-below-target" ? 15 : generic ? nextHead : 12)
              .map((u) => u.id),
            late.id,
          ])
          return
        }
        expect(seen).not.toContain(SessionCompaction.Event.Compacted.type)
        expect(
          stored.find((m) => m.info.id === marker.info.id)?.parts.find((p) => p.type === "compaction")?.tail_start_id,
        ).toBeUndefined()
      }).pipe(
        withCompaction({
          llm: stub.llmLayer,
          provider: ProviderTest.fake({ model: createModel({ context: 220_000, output: 20_000 }) }),
          config: cfg(
            mode === "retention-disabled" ? { tail_turns: 0 } : mode === "cap-below-target" ? { tail_turns: 2 } : {},
          ),
        }),
      )
    })
  }

  itCompaction.instance("cancelling preparation between rejected summary attempts settles the pending summary", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const stub = llm()
      stub.push(
        Stream.fail(
          new APICallError({
            message: "Prompt exceeds max length",
            url: "https://example.test",
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
          }),
        ),
      )
      let transforms = 0
      const hooks = Layer.mock(Plugin.Service)({
        trigger: (name, _input, out) =>
          name === "experimental.chat.messages.transform" && ++transforms === 2
            ? Deferred.succeed(gate, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(out),
        list: () => Effect.succeed([]),
        init: () => Effect.void,
      })
      yield* Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const chat = yield* sessions.create({})
        for (let i = 0; i < 16; i++) yield* createUserMessage(chat.id, "g".repeat(30000))
        yield* createSummaryCompaction(chat.id)
        const history = yield* sessions.messages({ sessionID: chat.id })
        const job = yield* SessionCompaction.use
          .process({ sessionID: chat.id, parentID: history.at(-1)!.info.id, messages: history, auto: false })
          .pipe(Effect.forkChild)
        yield* Deferred.await(gate).pipe(Effect.timeout("5 seconds"))
        yield* Fiber.interrupt(job)
        const assistants = (yield* sessions.messages({ sessionID: chat.id })).filter(
          (m) => m.info.role === "assistant" && m.info.summary,
        )
        expect(assistants).toHaveLength(1)
        expect(assistants[0]?.info).toMatchObject({ finish: "error", error: { name: "MessageAbortedError" } })
      }).pipe(
        withCompaction({
          llm: stub.llmLayer,
          plugin: hooks,
          provider: ProviderTest.fake({ model: createModel({ context: 220000, output: 20000 }) }),
        }),
      )
    }),
  )

  for (const auto of [false, true]) {
    itCompaction.instance(`ordinary retry keeps late inputs outside its marker boundary (auto=${auto})`, () => {
      const stub = llm()
      const requests: string[] = []
      stub.push(reply("replacement-summary", (input) => requests.push(JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const context = yield* TestInstance
        const sessions = yield* SessionNs.Service
        const chat = yield* sessions.create({})
        const old = yield* createUserMessage(chat.id, "old-prefix")
        yield* createAssistantMessage(chat.id, old.id, context.directory)
        const retained = yield* createUserMessage(chat.id, "retained-tail")
        yield* createSummaryCompaction(chat.id)
        const marker = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
        const failed = yield* createSummaryAssistantMessage(
          chat.id,
          marker.info.id,
          context.directory,
          "failed-attempt",
        )
        yield* sessions.updateMessage({
          ...failed,
          error: new SessionV1.AbortedError({ message: "cancelled" }).toObject(),
        })
        const late = yield* createUserMessage(chat.id, "late-input")
        yield* SessionCompaction.use.process({
          parentID: marker.info.id,
          sessionID: chat.id,
          auto,
          messages: yield* MessageV2.filterCompactedEffect(chat.id),
        })
        const stored = yield* sessions.messages({ sessionID: chat.id })
        const part = stored
          .find((message) => message.info.id === marker.info.id)!
          .parts.find((part) => part.type === "compaction")
        expect(part?.type === "compaction" && part.tail_start_id).toBeUndefined()
        expect(yield* retainedCount(chat.id)).toBe(1)
        const projected = yield* MessageV2.filterCompactedEffect(chat.id)
        expect(projected.map((message) => message.info.id)).not.toContain(old.id)
        expect(projected.map((message) => message.info.id)).not.toContain(failed.id)
        expect(projected.slice(2, 4).map((message) => message.info.id)).toEqual([retained.id, late.id])
        expect(projected[1]?.info).toMatchObject({ role: "assistant", parentID: marker.info.id, summary: true })
        expect(requests).toHaveLength(1)
        expect(requests[0]).toContain("old-prefix")
        for (const text of ["retained-tail", "late-input", "failed-attempt"]) expect(requests[0]).not.toContain(text)
        expect(stored.find((message) => message.info.id === failed.id)?.parts).toContainEqual(
          expect.objectContaining({ type: "text", text: "failed-attempt" }),
        )
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 1000 }) }))
    })
  }

  itCompaction.instance("explicit n=0 overrides a legacy marker without rewriting it", () => {
    const stub = llm()
    stub.push(reply("full replacement summary"))
    return Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const chat = yield* sessions.create({})
      const old = yield* createUserMessage(chat.id, "must-be-summarized")
      yield* createSummaryCompaction(chat.id)
      const marker = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
      const part = marker.parts.find((part) => part.type === "compaction")!
      yield* sessions.updatePart({ ...part, tail_start_id: old.id })
      yield* SessionCompaction.use.process({
        parentID: marker.info.id,
        sessionID: chat.id,
        auto: false,
        messages: yield* MessageV2.filterCompactedEffect(chat.id),
      })
      const projected = yield* MessageV2.filterCompactedEffect(chat.id)
      expect(projected).toHaveLength(2)
      expect(projected[0]?.info.id).toBe(marker.info.id)
      expect(projected[1]?.info).toMatchObject({ n: 0 })
      expect(projected[0]?.parts.find((part) => part.type === "compaction")?.tail_start_id).toBe(old.id)
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 0 }) }))
  })

  itCompaction.instance("overflow fallback summarizes only the history before its marker", () => {
    const stub = llm()
    const requests: string[] = []
    stub.push(reply("fallback summary", (input) => requests.push(JSON.stringify(input.messages))))
    return Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const chat = yield* sessions.create({})
      const old = yield* createUserMessage(chat.id, "only-old-user")
      yield* createSummaryCompaction(chat.id)
      const marker = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
      const late = yield* createUserMessage(chat.id, "fallback-late-input")
      yield* SessionCompaction.use.process({
        parentID: marker.info.id,
        sessionID: chat.id,
        auto: true,
        overflow: true,
        messages: yield* MessageV2.filterCompactedEffect(chat.id),
      })
      expect(requests).toHaveLength(1)
      expect(requests[0]).not.toContain("only-old-user")
      expect(requests[0]).not.toContain("fallback-late-input")
      const projected = yield* MessageV2.filterCompactedEffect(chat.id)
      expect(projected.slice(0, 4).map((message) => message.info.id)).toEqual([
        marker.info.id,
        expect.any(String),
        old.id,
        late.id,
      ])
      expect(projected.filter((message) => message.info.id === old.id)).toHaveLength(1)
      const stored = yield* sessions.messages({ sessionID: chat.id })
      expect(
        stored.filter(
          (message) =>
            message.info.role === "user" &&
            message.parts.some((part) => part.type === "text" && part.text === "only-old-user"),
        ),
      ).toHaveLength(1)
      expect(stored.at(-1)?.parts).toContainEqual(
        expect.objectContaining({ type: "text", text: expect.stringContaining("previous request exceeded") }),
      )
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 0 }) }))
  })

  it.instance(
    "throws when parent is not a user message",
    Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const reply = yield* createAssistantMessage(session.id, msg.id, test.directory)
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const exit = yield* Effect.exit(
        SessionCompaction.use.process({
          parentID: reply.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        }),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error).toBeInstanceOf(Error)
        if (error instanceof Error) {
          expect(error.message).toContain(`Compaction parent must be a user message: ${reply.id}`)
        }
      }
    }),
  )

  it.instance(
    "publishes compacted event on continue",
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })
      const done = yield* Deferred.make<void, Error>()
      const seen: string[] = []
      const unsub = yield* events.listen((evt) => {
        seen.push(evt.type)
        if (evt.type !== SessionCompaction.Event.Compacted.type) return Effect.void
        if ((evt.data as typeof SessionCompaction.Event.Compacted.data.Type).sessionID !== session.id)
          return Effect.void
        Deferred.doneUnsafe(done, Effect.void)
        return Effect.void
      })
      yield* Effect.addFinalizer(() => unsub)

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      yield* Deferred.await(done).pipe(Effect.timeout("500 millis"))
      expect(result).toBe("continue")
      expect(seen).toContain(SessionCompaction.Event.Compacted.type)
      expect(seen.filter((type) => type.startsWith("session.next."))).toEqual([])
    }),
  )

  itCompaction.instance(
    "keeps a length-truncated summary out of completed compactions",
    () => {
      const stub = llm()
      stub.push(
        Stream.make(
          LLMEvent.textStart({ id: "txt-length" }),
          LLMEvent.textDelta({ id: "txt-length", text: "partial summary" }),
          LLMEvent.textEnd({ id: "txt-length" }),
          LLMEvent.stepFinish({ index: 0, reason: "length", usage: basicUsage() }),
          LLMEvent.finish({ reason: "length", usage: basicUsage() }),
        ),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const events = yield* EventV2Bridge.Service
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const seen: string[] = []
        const off = yield* events.listen((event) => {
          seen.push(event.type)
          return Effect.void
        })

        const result = yield* SessionCompaction.use.process({
          parentID: msg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })
        yield* off

        const compacted = yield* ssn.messages({ sessionID: session.id })
        const summary = compacted.find((item) => item.info.role === "assistant" && item.info.summary)

        expect(result).toBe("stop")
        expect(summary?.info.role).toBe("assistant")
        if (summary?.info.role === "assistant") {
          expect(summary.info.finish).toBe("length")
          expect(summary.info.error?.name).toBe("MessageOutputLengthError")
        }
        expect(summary?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "partial summary" }))
        expect(seen).toContain(SessionNs.Event.Error.type)
        expect(seen).not.toContain(SessionCompaction.Event.Compacted.type)
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "keeps only the final summary attempt after unsettled retry exhaustion",
    () => {
      const stub = llm()
      for (const [index, text] of ["discarded summary 1", "discarded summary 2", "final partial summary"].entries()) {
        const id = `txt-unsettled-${index}`
        stub.push(
          Stream.make(
            LLMEvent.textStart({ id }),
            LLMEvent.textDelta({ id, text }),
            LLMEvent.textEnd({ id }),
            LLMEvent.finish({ reason: "stop", usage: basicUsage() }),
          ),
        )
      }
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const events = yield* EventV2Bridge.Service
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const seen: string[] = []
        const off = yield* events.listen((event) => {
          seen.push(event.type)
          return Effect.void
        })

        const result = yield* SessionCompaction.use.process({
          parentID: msg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })
        yield* off

        const compacted = yield* ssn.messages({ sessionID: session.id })
        const summary = compacted.find((item) => item.info.role === "assistant" && item.info.summary)

        expect(result).toBe("stop")
        expect(summary?.info.role).toBe("assistant")
        if (summary?.info.role === "assistant") {
          expect(summary.info.finish).toBe("error")
          expect(summary.info.error).toMatchObject({
            name: "UnknownError",
            data: { message: "Provider stream ended without a settled model step" },
          })
        }
        expect(summary?.parts).not.toContainEqual(
          expect.objectContaining({ type: "text", text: "discarded summary 1" }),
        )
        expect(summary?.parts).not.toContainEqual(
          expect.objectContaining({ type: "text", text: "discarded summary 2" }),
        )
        expect(summary?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "final partial summary" }))
        expect(seen).toContain(SessionNs.Event.Error.type)
        expect(seen).not.toContain(SessionCompaction.Event.Compacted.type)
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
    15_000,
  )

  itCompaction.instance(
    "marks summary message as errored on compact result",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      const summary = (yield* ssn.messages({ sessionID: session.id })).find(
        (msg) => msg.info.role === "assistant" && msg.info.summary,
      )

      expect(result).toBe("stop")
      expect(summary?.info.role).toBe("assistant")
      if (summary?.info.role === "assistant") {
        expect(summary.info.finish).toBe("error")
        expect(JSON.stringify(summary.info.error)).toContain("Session too large to compact")
      }
    }).pipe(withCompaction({ result: "compact" })),
  )

  it.instance(
    "adds synthetic continue prompt when auto is enabled",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      const all = yield* ssn.messages({ sessionID: session.id })
      const last = all.at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      expect(last?.parts[0]).toMatchObject({
        type: "text",
        synthetic: true,
        metadata: { compaction_continue: true },
      })
      if (last?.parts[0]?.type === "text") {
        expect(last.parts[0].text).toContain("Continue if you have next steps")
      }
    }),
  )

  itCompaction.instance(
    "persists the retained message count on the summary",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "first")
      yield* createUserMessage(session.id, "second")
      yield* createUserMessage(session.id, "third")
      yield* createSummaryCompaction(session.id)

      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({
        parentID: parent!,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      expect(yield* retainedCount(session.id)).toBe(2)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 10_000 }) })),
  )

  itCompaction.instance(
    "shrinks retained tail to fit preserve token budget",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "first")
      yield* createUserMessage(session.id, "x".repeat(2_000))
      yield* createUserMessage(session.id, "tiny")
      yield* createSummaryCompaction(session.id)

      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({
        parentID: parent!,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      expect(yield* retainedCount(session.id)).toBe(1)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 100 }) })),
  )

  itCompaction.instance(
    "falls back to full summary when even one recent turn exceeds preserve token budget",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "first")
        yield* createUserMessage(session.id, "y".repeat(2_000))
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(yield* retainedCount(session.id)).toBe(0)
        expect(captured).toContain("yyyy")
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 20 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "summary input keeps head, tail hint and non-zero exit for a long tool result",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const first = yield* createUserMessage(session.id, "first")
        const assistant = yield* createAssistantMessage(session.id, first.id, "/tmp")
        const longOutput = `${"HEAD_MARKER\n"}${"a".repeat(3_000)}${"TAIL_MARKER\n(Results are truncated...)\nFull output saved to: /tmp/tool_x"}`
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: assistant.id,
          sessionID: session.id,
          type: "tool",
          tool: "bash",
          callID: "call_exit_e2e",
          state: {
            status: "completed",
            input: { command: "deploy --quiet" },
            output: longOutput,
            title: "deploy",
            metadata: { exit: 7 },
            time: { start: 0, end: 1 },
          },
        })
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(captured).toContain("HEAD_MARKER")
        expect(captured).toContain("[... 1084 chars truncated ...]")
        expect(captured).toContain("Full output saved to: /tmp/tool_x")
        expect(captured).toContain("[exit code: 7]")
        expect(captured).not.toContain("a".repeat(1_500))
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 20 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "attachment descriptions keep the saved tool output reachable in the summary request",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const user = yield* createUserMessage(session.id, "Inspect the returned shots")
        const assistant = yield* createAssistantMessage(session.id, user.id, "/tmp")
        const outputPath = "/tmp/" + "camera-results/".repeat(50) + "tool-output-photos"
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: assistant.id,
          sessionID: session.id,
          type: "tool",
          tool: "camera",
          callID: "camera-shots",
          state: {
            status: "completed",
            input: {},
            title: "shots",
            output: `captured shots\n${"log\n".repeat(900)}Full output saved to: ${outputPath}`,
            metadata: { truncated: true, outputPath },
            time: { start: 0, end: 1 },
            attachments: Array.from({ length: 40 }, (_, i) => ({
              type: "file",
              id: PartID.ascending(),
              messageID: assistant.id,
              sessionID: session.id,
              mime: "image/png",
              filename: `camera-${i}.png`,
              url: "data:image/png;base64,aW1hZ2U=",
            })),
          },
        })
        yield* createSummaryCompaction(session.id)
        const messages = yield* ssn.messages({ sessionID: session.id })
        const parentID = messages.at(-1)!.info.id
        yield* SessionCompaction.use.process({ parentID, messages, sessionID: session.id, auto: false })
        expect(captured).toContain("captured shots")
        expect(captured).toContain(outputPath)
        expect(captured).not.toContain("aW1hZ2U=")
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 20 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "falls back to full summary when retained tail media exceeds preserve token budget",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older")
        const recent = yield* createUserMessage(session.id, "recent image turn")
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: recent.id,
          sessionID: session.id,
          type: "file",
          mime: "image/png",
          filename: "big.png",
          url: `data:image/png;base64,${"a".repeat(4_000)}`,
        })
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(yield* retainedCount(session.id)).toBe(0)
        expect(captured).toContain("recent image turn")
        expect(captured).toContain("Attached image/png: big.png")
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 100 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "retains a split turn suffix when a later message fits the preserve token budget",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const test = yield* TestInstance
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older")
        const recent = yield* createUserMessage(session.id, "recent turn")
        const large = yield* createAssistantMessage(session.id, recent.id, test.directory)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: large.id,
          sessionID: session.id,
          type: "text",
          text: "z".repeat(2_000),
        })
        const keep = yield* createAssistantMessage(session.id, recent.id, test.directory)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: keep.id,
          sessionID: session.id,
          type: "text",
          text: "keep tail",
        })
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(yield* retainedCount(session.id)).toBe(1)
        expect(captured).toContain("zzzz")
        expect(captured).not.toContain("keep tail")

        const filtered = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
        expect(filtered.map((msg) => msg.info.id).slice(0, 3)).toEqual([parent!, expect.any(String), keep.id])
        expect(filtered[1]?.info.role).toBe("assistant")
        expect(filtered[1]?.info.role === "assistant" ? filtered[1].info.summary : false).toBe(true)
        expect(filtered.map((msg) => msg.info.id)).not.toContain(large.id)
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 100 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "allows plugins to disable synthetic continue prompt",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      const all = yield* ssn.messages({ sessionID: session.id })
      const last = all.at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("assistant")
      expect(
        all.some(
          (msg) =>
            msg.info.role === "user" &&
            msg.parts.some(
              (part) => part.type === "text" && part.synthetic && part.text.includes("Continue if you have next steps"),
            ),
        ),
      ).toBe(false)
    }).pipe(withCompaction({ plugin: autocontinue(false) })),
  )

  itCompaction.instance("keeps the replay configuration on overflow when no newer user arrives", () => {
    const stub = llm()
    stub.push(reply("summary"))
    return Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const compact = yield* SessionCompaction.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "root")
      const original = yield* ssn.updateMessage({
        ...(yield* createUserMessage(session.id, "replay this turn")),
        agent: "plan",
        model: { providerID: ref.providerID, modelID: ModelV2.ID.make("replacement-model"), variant: "high" },
        system: "Keep this replay system instruction.",
        tools: { bash: false },
        format: new SessionV1.OutputFormatJsonSchema({
          type: "json_schema",
          schema: { type: "object", properties: { answer: { type: "string" } } },
          retryCount: 3,
        }),
      })
      yield* compact.create({
        sessionID: session.id,
        agent: "build",
        model: original.model,
        auto: true,
        overflow: true,
      })
      const messages = yield* ssn.messages({ sessionID: session.id })
      const marker = messages.at(-1)!
      expect(
        yield* compact.process({
          parentID: marker.info.id,
          messages,
          sessionID: session.id,
          auto: true,
          overflow: true,
        }),
      ).toBe("continue")
      const replay = MessageV2.latest(yield* ssn.messages({ sessionID: session.id })).user
      expect(replay?.id).not.toBe(original.id)
      expect(replay?.id).not.toBe(marker.info.id)
      expect(replay?.agent).toBe(original.agent)
      expect(replay?.model).toEqual(original.model)
      expect(replay?.system).toBe(original.system)
      expect(replay?.tools).toEqual(original.tools)
      expect(replay?.format).toEqual(original.format)
    }).pipe(
      withCompaction({
        llm: stub.llmLayer,
        provider: ProviderTest.fake({
          model: { ...createModel({ context: 100_000, output: 10_000 }), id: ModelV2.ID.make("replacement-model") },
        }),
      }),
    )
  })

  itCompaction.instance("keeps JS chronology when continuation users have custom Unicode IDs", () => {
    const stub = llm()
    stub.push(reply("summary"))
    return Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const compact = yield* SessionCompaction.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "root")
      yield* compact.create({ sessionID: session.id, agent: "build", model: ref, auto: true })
      const marker = (yield* ssn.messages({ sessionID: session.id })).at(-1)!
      const created = Date.now()
      // SQLite sorts the emoji last; JS sorts the BMP private-use character
      // last. Continuation selection must match prompt.latest's JS ordering.
      for (const [id, agent] of [
        ["msg_custom_\uE000", "plan"],
        ["msg_custom_\u{1F600}", "build"],
      ] as const) {
        yield* ssn.updateMessage({
          id: MessageID.make(id),
          role: "user",
          sessionID: session.id,
          time: { created },
          agent,
          model: { ...ref, variant: agent },
        })
      }
      expect(
        yield* compact.process({
          parentID: marker.info.id,
          messages: yield* ssn.messages({ sessionID: session.id }),
          sessionID: session.id,
          auto: true,
        }),
      ).toBe("continue")
      const continuation = (yield* ssn.messages({ sessionID: session.id })).find((message) =>
        message.parts.some((part) => part.type === "text" && part.metadata?.compaction_continue === true),
      )
      expect(continuation?.info).toMatchObject({ agent: "plan", model: { ...ref, variant: "plan" } })
    }).pipe(withCompaction({ llm: stub.llmLayer }))
  })

  itCompaction.instance("refreshes continuation configuration after the autocontinue plugin awaits a user", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const calls: Array<{ agent: string; model: Provider.Model; message: SessionV1.User }> = []
      const stub = llm()
      stub.push(reply("summary"))
      yield* Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const compact = yield* SessionCompaction.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "root")
        yield* compact.create({ sessionID: session.id, agent: "build", model: ref, auto: true })
        const marker = (yield* ssn.messages({ sessionID: session.id })).at(-1)!
        const before = yield* ssn.updateMessage({
          ...(yield* createUserMessage(session.id, "before plugin")),
          agent: "plan",
          model: { ...ref, variant: "high" },
          system: "before system",
          tools: { glob: false },
          format: new SessionV1.OutputFormatText({ type: "text" }),
        })
        const run = yield* compact
          .process({
            parentID: marker.info.id,
            messages: yield* ssn.messages({ sessionID: session.id }),
            sessionID: session.id,
            auto: true,
          })
          .pipe(Effect.forkChild)
        yield* Deferred.await(ready).pipe(Effect.timeout("10 seconds"))
        expect(calls).toHaveLength(1)
        expect(calls[0]?.agent).toBe(before.agent)
        expect(calls[0]?.model.id).toBe(before.model.modelID)
        expect(calls[0]?.message).toEqual(before)
        const during = yield* ssn.updateMessage({
          ...(yield* createUserMessage(session.id, "during plugin")),
          agent: "build",
          model: { providerID: ref.providerID, modelID: ModelV2.ID.make("replacement-model"), variant: "low" },
          system: "during system",
          tools: { bash: false },
          format: new SessionV1.OutputFormatJsonSchema({
            type: "json_schema",
            schema: { type: "object" },
            retryCount: 3,
          }),
        })
        yield* Deferred.succeed(release, void 0)
        expect(yield* Fiber.join(run)).toBe("continue")
        const next = MessageV2.latest(yield* ssn.messages({ sessionID: session.id })).user
        expect(next?.id).not.toBe(during.id)
        expect(next?.agent).toBe(during.agent)
        expect(next?.model).toEqual(during.model)
        expect(next?.system).toBe(during.system)
        expect(next?.tools).toEqual(during.tools)
        expect(next?.format).toEqual(during.format)
      }).pipe(
        withCompaction({
          llm: stub.llmLayer,
          plugin: Layer.mock(Plugin.Service)({
            trigger: <Name extends string, Input, Output>(name: Name, input: Input, output: Output) => {
              if (name !== "experimental.compaction.autocontinue") return Effect.succeed(output)
              calls.push(input as (typeof calls)[number])
              return Deferred.succeed(ready, void 0).pipe(Effect.andThen(Deferred.await(release)), Effect.as(output))
            },
            list: () => Effect.succeed([]),
            init: () => Effect.void,
          }),
        }),
      )
    }),
  )

  itCompaction.instance("reuses the stored user input with a view-only media placeholder", () => {
    const stub = llm()
    stub.push(reply("summary"))
    return Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "root")
      const replay = yield* createUserMessage(session.id, "image")
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: replay.id,
        sessionID: session.id,
        type: "file",
        mime: "image/png",
        filename: "cat.png",
        url: "https://example.com/cat.png",
      })
      yield* SessionCompaction.use.create({
        sessionID: session.id,
        agent: "build",
        model: ref,
        auto: true,
        overflow: true,
        protectedFrom: replay.id,
      })
      const msg = (yield* ssn.messages({ sessionID: session.id })).at(-1)!.info
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
        overflow: true,
      })

      const last = (yield* MessageV2.filterCompactedEffect(session.id)).find((m) => m.info.id === replay.id)
      expect(
        (yield* ssn.messages({ sessionID: session.id }))
          .find((m) => m.info.id === replay.id)
          ?.parts.some((p) => p.type === "file"),
      ).toBe(true)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      expect(last?.parts.some((part) => part.type === "file")).toBe(false)
      expect(
        last?.parts.some((part) => part.type === "text" && part.text.includes("Attached image/png: cat.png")),
      ).toBe(true)
    }).pipe(withCompaction({ llm: stub.llmLayer }))
  })

  it.instance(
    "falls back to overflow guidance when no replayable turn exists",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "earlier")
      const msg = yield* createUserMessage(session.id, "current")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
        overflow: true,
      })

      const last = (yield* ssn.messages({ sessionID: session.id })).at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      if (last?.parts[0]?.type === "text") {
        expect(last.parts[0].text).toContain("previous request exceeded the provider's size limit")
      }
    }),
  )

  itCompaction.instance(
    "stops quickly when aborted during retry backoff",
    () => {
      const stub = llm()
      stub.push(
        Stream.fromAsyncIterable(
          {
            async *[Symbol.asyncIterator]() {
              yield LLMEvent.stepStart({ index: 0 })
              throw new APICallError({
                message: "boom",
                url: "https://example.com/v1/chat/completions",
                requestBodyValues: {},
                statusCode: 503,
                responseHeaders: { "retry-after-ms": "10000" },
                responseBody: '{"error":"boom"}',
                isRetryable: true,
              })
            },
          },
          (err) => err,
        ),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const events = yield* EventV2Bridge.Service
        const ready = yield* Deferred.make<void>()
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const off = yield* events.listen((evt) => {
          if (evt.type !== SessionStatus.Event.Status.type) return Effect.void
          const data = evt.data as typeof SessionStatus.Event.Status.data.Type
          if (data.sessionID !== session.id || data.status.type !== "retry") return Effect.void
          Deferred.doneUnsafe(ready, Effect.void)
          return Effect.void
        })
        yield* Effect.addFinalizer(() => off)

        const fiber = yield* SessionCompaction.use
          .process({
            parentID: msg.id,
            messages: msgs,
            sessionID: session.id,
            auto: false,
          })
          .pipe(Effect.forkChild)

        yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))
        const start = Date.now()
        yield* Fiber.interrupt(fiber)
        const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("250 millis"))

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterrupts(exit.cause)).toBe(true)
          expect(Date.now() - start).toBeLessThan(250)
        }
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
    { timeout: 10_000 },
  )

  itCompaction.instance(
    "does not leave a summary assistant when aborted before processor setup",
    () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>()
        return yield* Effect.gen(function* () {
          const ssn = yield* SessionNs.Service
          const session = yield* ssn.create({})
          const msg = yield* createUserMessage(session.id, "hello")
          const msgs = yield* ssn.messages({ sessionID: session.id })
          const fiber = yield* SessionCompaction.use
            .process({
              parentID: msg.id,
              messages: msgs,
              sessionID: session.id,
              auto: false,
            })
            .pipe(Effect.forkChild)

          yield* Deferred.await(ready).pipe(Effect.timeout("1 second"))
          yield* Fiber.interrupt(fiber)
          const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("250 millis"))
          const all = yield* ssn.messages({ sessionID: session.id })

          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
          expect(all.some((msg) => msg.info.role === "assistant" && msg.info.summary)).toBe(false)
        }).pipe(withCompaction({ plugin: plugin(ready) }))
      }),
    { git: true },
  )

  itCompaction.instance(
    "silently drops reasoning-delta arriving without prior reasoning-start",
    () => {
      // Regression: PR initially auto-created a reasoning Part for orphan deltas (no preceding
      // reasoning-start). Reverted to match dev — drop silently. Pinned here so any future
      // change to processor.ts reasoning-delta handling triggers this test.
      const stub = llm()
      stub.push(
        Stream.make(
          LLMEvent.reasoningDelta({ id: "orphan-1", text: "stray reasoning" }),
          LLMEvent.textStart({ id: "txt-0" }),
          LLMEvent.textDelta({ id: "txt-0", text: "summary" }),
          LLMEvent.textEnd({ id: "txt-0" }),
          LLMEvent.stepFinish({ index: 0, reason: "stop", usage: basicUsage() }),
          LLMEvent.finish({ reason: "stop", usage: basicUsage() }),
        ),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        yield* SessionCompaction.use.process({
          parentID: msg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        const summary = (yield* ssn.messages({ sessionID: session.id })).find(
          (item) => item.info.role === "assistant" && item.info.summary,
        )
        expect(summary?.parts.some((part) => part.type === "reasoning")).toBe(false)
        // Sanity: the text part still got through.
        expect(summary?.parts.some((part) => part.type === "text" && part.text === "summary")).toBe(true)
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "does not allow tool calls while generating the summary",
    () => {
      const stub = llm()
      stub.push(
        Stream.make(
          LLMEvent.toolCall({ id: "call-1", name: "_noop", input: {} }),
          LLMEvent.stepFinish({
            index: 0,
            reason: "tool-calls",
            usage: basicUsage(),
          }),
          LLMEvent.finish({
            reason: "tool-calls",
            usage: basicUsage(),
          }),
        ),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        yield* SessionCompaction.use.process({ parentID: msg.id, messages: msgs, sessionID: session.id, auto: false })

        const summary = (yield* ssn.messages({ sessionID: session.id })).find(
          (item) => item.info.role === "assistant" && item.info.summary,
        )

        expect(summary?.info.role).toBe("assistant")
        expect(summary?.parts.some((part) => part.type === "tool")).toBe(false)
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "summarizes only the head while keeping recent tail out of summary input",
    () => {
      const stub = llm()
      let messages: LLM.StreamInput["messages"] = []
      stub.push(
        reply("summary", (input) => {
          messages = input.messages
        }),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older context")
        yield* createUserMessage(session.id, "keep this turn")
        yield* createUserMessage(session.id, "and this one too")
        yield* createCompactionMarker(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({
          parentID: parent!,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        const captured = JSON.stringify(messages)
        expect(messages).toHaveLength(1)
        expect(messages[0]?.role).toBe("user")
        expect(captured).toContain("Here is the conversation so far:")
        expect(captured).toContain("<conversation>")
        expect(captured.indexOf("[User]: older context")).toBeLessThan(
          captured.indexOf("Create a new anchored summary"),
        )
        expect(captured).toContain("[User]: older context")
        expect(captured).not.toContain("keep this turn")
        expect(captured).not.toContain("and this one too")
        expect(captured).not.toContain("What did we do so far?")
      }).pipe(
        withCompaction({
          llm: stub.llmLayer,
          config: cfg({ tail_turns: 2, preserve_recent_tokens: 10_000 }),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "anchors repeated compactions with the previous summary",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary one"))
      stub.push(
        reply("summary two", (input) => {
          captured = JSON.stringify(input.messages)
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older context")
        yield* createUserMessage(session.id, "keep this turn")
        yield* createCompactionMarker(session.id)

        let msgs = yield* ssn.messages({ sessionID: session.id })
        let parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        yield* createUserMessage(session.id, "latest turn")
        yield* createCompactionMarker(session.id)

        msgs = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
        parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(captured).toContain("<prior-summary>")
        expect(captured).toContain("summary one")
        expect(captured.match(/summary one/g)?.length).toBe(1)
        expect(captured.indexOf("latest turn")).toBeLessThan(captured.indexOf("<prior-summary>"))
        expect(captured).toContain("summary of the conversation before the <conversation> above")
        expect(captured).toContain("## Important Details")
        expect(captured).toContain("## Work State")
      }).pipe(withCompaction({ llm: stub.llmLayer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "keeps plugin context outside the serialized conversation",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(
        reply("summary", (input) => {
          captured = JSON.stringify(input.messages)
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older context")
        yield* createUserMessage(session.id, "keep this turn")
        yield* createUserMessage(session.id, "and this one too")
        yield* createCompactionMarker(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({
          parentID: parent!,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(captured).toContain("Prioritize unresolved migration details")
        expect(captured.indexOf("</conversation>")).toBeLessThan(
          captured.indexOf("Prioritize unresolved migration details"),
        )
      }).pipe(
        withCompaction({
          llm: stub.llmLayer,
          plugin: compactionContext("Prioritize unresolved migration details"),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "serializes repeated compaction history as one user message",
    () => {
      const stub = llm()
      let captured: LLM.StreamInput["messages"] = []
      stub.push(
        reply("summary two", (input) => {
          captured = input.messages
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const test = yield* TestInstance
        const session = yield* ssn.create({})
        const turn = yield* createUserMessage(session.id, "original request")
        const kept = yield* createAssistantMessage(session.id, turn.id, test.directory)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: kept.id,
          sessionID: session.id,
          type: "tool",
          callID: "read-call",
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: "src/index.ts" },
            output: "file contents",
            title: "src/index.ts",
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          },
        })

        const previous = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          model: ref,
          sessionID: session.id,
          agent: "build",
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: previous.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
          tail_start_id: kept.id,
        })
        yield* createSummaryAssistantMessage(session.id, previous.id, test.directory, "summary one")
        yield* createCompactionMarker(session.id)

        const msgs = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(captured).toHaveLength(1)
        expect(captured[0]?.role).toBe("user")
        expect(JSON.stringify(captured)).toContain('[Assistant tool call]: read({\\"filePath\\":\\"src/index.ts\\"})')
        expect(JSON.stringify(captured)).toContain("[Tool result]: file contents")
        expect(JSON.stringify(captured)).not.toContain('\\"role\\":\\"assistant\\"')
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 0 }) }))
    },
    { git: true },
  )

  itCompaction.instance("keeps recent pre-compaction turns across repeated compactions", () => {
    const stub = llm()
    stub.push(reply("summary one"))
    stub.push(reply("summary two"))

    return Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* createUserMessage(session.id, "one")
      const u2 = yield* createUserMessage(session.id, "two")
      const u3 = yield* createUserMessage(session.id, "three")
      yield* createCompactionMarker(session.id)

      let msgs = yield* ssn.messages({ sessionID: session.id })
      let parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      const u4 = yield* createUserMessage(session.id, "four")
      yield* createCompactionMarker(session.id)

      msgs = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
      parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      const filtered = MessageV2.filterCompacted(yield* MessageV2.stream(session.id))
      const ids = filtered.map((msg) => msg.info.id)

      expect(ids).not.toContain(u1.id)
      expect(ids).not.toContain(u2.id)
      expect(ids).toContain(u3.id)
      expect(ids).toContain(u4.id)
      expect(filtered.some((msg) => msg.info.role === "assistant" && msg.info.summary)).toBe(true)
      expect(
        filtered.some((msg) => msg.info.role === "user" && msg.parts.some((part) => part.type === "compaction")),
      ).toBe(true)
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 2, preserve_recent_tokens: 10_000 }) }))
  })

  itCompaction.instance(
    "ignores previous summaries when sizing the retained tail",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const test = yield* TestInstance
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "older")
      const keep = yield* createUserMessage(session.id, "keep this turn")
      const keepReply = yield* createAssistantMessage(session.id, keep.id, test.directory)
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: keepReply.id,
        sessionID: session.id,
        type: "text",
        text: "keep reply",
      })

      yield* createCompactionMarker(session.id)
      const firstCompaction = (yield* ssn.messages({ sessionID: session.id })).at(-1)?.info.id
      expect(firstCompaction).toBeTruthy()
      yield* createSummaryAssistantMessage(session.id, firstCompaction!, test.directory, "summary ".repeat(800))

      const recent = yield* createUserMessage(session.id, "recent turn")
      const recentReply = yield* createAssistantMessage(session.id, recent.id, test.directory)
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: recentReply.id,
        sessionID: session.id,
        type: "text",
        text: "recent reply",
      })

      yield* createCompactionMarker(session.id)
      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      expect(yield* retainedCount(session.id)).toBe(4)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 500 }) })),
  )
})

describe("util.token.estimate", () => {
  test("estimates tokens from text (4 chars per token)", () => {
    const text = "x".repeat(4000)
    expect(Token.estimate(text)).toBe(1000)
  })

  test("estimates tokens from larger text", () => {
    const text = "y".repeat(20_000)
    expect(Token.estimate(text)).toBe(5000)
  })

  test("returns 0 for empty string", () => {
    expect(Token.estimate("")).toBe(0)
  })
})

describe("SessionNs.getUsage", () => {
  test("normalizes standard usage to token format", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
    })

    expect(result.tokens.input).toBe(1000)
    expect(result.tokens.output).toBe(500)
    expect(result.tokens.reasoning).toBe(0)
    expect(result.tokens.cache.read).toBe(0)
    expect(result.tokens.cache.write).toBe(0)
  })

  test("extracts cached tokens to cache.read", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cacheReadInputTokens: 200 }),
    })

    expect(result.tokens.input).toBe(800)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("handles anthropic cache write metadata", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }),
      metadata: {
        anthropic: {
          cacheCreationInputTokens: 300,
        },
      },
    })

    expect(result.tokens.cache.write).toBe(300)
  })

  test("subtracts cached tokens for anthropic provider", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    // AI SDK v6 normalizes inputTokens to include cached tokens for all providers
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cacheReadInputTokens: 200 }),
      metadata: {
        anthropic: {},
      },
    })

    expect(result.tokens.input).toBe(800)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("separates reasoning tokens from output tokens", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, reasoningTokens: 100, totalTokens: 1500 }),
    })

    expect(result.tokens.input).toBe(1000)
    expect(result.tokens.output).toBe(400)
    expect(result.tokens.reasoning).toBe(100)
    expect(result.tokens.total).toBe(1500)
  })

  test("does not double count reasoning tokens in cost", () => {
    const model = createModel({
      context: 100_000,
      output: 32_000,
      cost: {
        input: 0,
        output: 15,
        cache: { read: 0, write: 0 },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 0, outputTokens: 1_000_000, reasoningTokens: 250_000, totalTokens: 1_000_000 }),
    })

    expect(result.tokens.output).toBe(750_000)
    expect(result.tokens.reasoning).toBe(250_000)
    expect(result.cost).toBe(15)
  })

  test("handles undefined optional values gracefully", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    })

    expect(result.tokens.input).toBe(0)
    expect(result.tokens.output).toBe(0)
    expect(result.tokens.reasoning).toBe(0)
    expect(result.tokens.cache.read).toBe(0)
    expect(result.tokens.cache.write).toBe(0)
    expect(Number.isNaN(result.cost)).toBe(false)
  })

  test("ignores malformed cost fields", () => {
    const model = createModel({
      context: 100_000,
      output: 32_000,
      cost: { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
    })
    Object.assign(model.cost, { input: {} })

    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000 }),
    })

    expect(result.cost).toBe(1.5)
  })

  test("calculates cost correctly", () => {
    const model = createModel({
      context: 100_000,
      output: 32_000,
      cost: {
        input: 3,
        output: 15,
        cache: { read: 0.3, write: 3.75 },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000 }),
    })

    expect(result.cost).toBe(3 + 1.5)
  })

  test("uses authoritative Copilot billed cost when provided", () => {
    const result = SessionNs.getUsage({
      model: createModel({
        context: 100_000,
        output: 32_000,
        cost: { input: 3, output: 15, cache: { read: 0.3, write: 0.3 } },
      }),
      usage: usage({ inputTokens: 11_774, outputTokens: 39, totalTokens: 11_813 }),
      metadata: { copilot: { totalNanoAiu: 4_473_525_000 } },
    })

    expect(result.cost).toBe(0.04473525)
  })

  test("uses matching context cost tier before over-200k fallback", () => {
    const model = createModel({
      context: 1_000_000,
      output: 32_000,
      cost: {
        input: 1,
        output: 2,
        cache: { read: 0.1, write: 0.5 },
        tiers: [
          {
            input: 3,
            output: 4,
            cache: { read: 0.3, write: 1.5 },
            tier: { type: "context", size: 200_000 },
          },
          {
            input: 5,
            output: 6,
            cache: { read: 0.5, write: 2.5 },
            tier: { type: "context", size: 500_000 },
          },
        ],
        experimentalOver200K: {
          input: 100,
          output: 100,
          cache: { read: 100, write: 100 },
        },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: usage({
        inputTokens: 650_000,
        outputTokens: 100_000,
        totalTokens: 750_000,
        cacheReadInputTokens: 100_000,
      }),
    })

    expect(result.tokens.input).toBe(550_000)
    expect(result.cost).toBe(2.75 + 0.6 + 0.05)
  })

  test("falls back to over-200k pricing when no cost tier matches", () => {
    const model = createModel({
      context: 1_000_000,
      output: 32_000,
      cost: {
        input: 1,
        output: 2,
        cache: { read: 0.1, write: 0.5 },
        tiers: [
          {
            input: 5,
            output: 6,
            cache: { read: 0.5, write: 2.5 },
            tier: { type: "context", size: 500_000 },
          },
        ],
        experimentalOver200K: {
          input: 3,
          output: 4,
          cache: { read: 0.3, write: 1.5 },
        },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 300_000, outputTokens: 100_000, totalTokens: 400_000 }),
    })

    expect(result.cost).toBe(0.9 + 0.4)
  })

  test.each(["@ai-sdk/anthropic", "@ai-sdk/amazon-bedrock", "@ai-sdk/google-vertex/anthropic"])(
    "computes total from components for %s models",
    (npm) => {
      const model = createModel({ context: 100_000, output: 32_000, npm })
      // AI SDK v6: inputTokens includes cached tokens for all providers
      const item = usage({
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        cacheReadInputTokens: 200,
      })
      if (npm === "@ai-sdk/amazon-bedrock") {
        const result = SessionNs.getUsage({
          model,
          usage: item,
          metadata: {
            bedrock: {
              usage: {
                cacheWriteInputTokens: 300,
              },
            },
          },
        })

        // inputTokens (1000) includes cache, so adjusted = 1000 - 200 - 300 = 500
        expect(result.tokens.input).toBe(500)
        expect(result.tokens.cache.read).toBe(200)
        expect(result.tokens.cache.write).toBe(300)
        // total = adjusted (500) + output (500) + cacheRead (200) + cacheWrite (300)
        expect(result.tokens.total).toBe(1500)
        return
      }

      const result = SessionNs.getUsage({
        model,
        usage: item,
        metadata: {
          anthropic: {
            cacheCreationInputTokens: 300,
          },
        },
      })

      // inputTokens (1000) includes cache, so adjusted = 1000 - 200 - 300 = 500
      expect(result.tokens.input).toBe(500)
      expect(result.tokens.cache.read).toBe(200)
      expect(result.tokens.cache.write).toBe(300)
      // total = adjusted (500) + output (500) + cacheRead (200) + cacheWrite (300)
      expect(result.tokens.total).toBe(1500)
    },
  )

  test("extracts cache write tokens from vertex metadata key", () => {
    const model = createModel({ context: 100_000, output: 32_000, npm: "@ai-sdk/google-vertex/anthropic" })
    const result = SessionNs.getUsage({
      model,
      usage: usage({ inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cacheReadInputTokens: 200 }),
      metadata: {
        vertex: {
          cacheCreationInputTokens: 300,
        },
      },
    })

    expect(result.tokens.input).toBe(500)
    expect(result.tokens.cache.read).toBe(200)
    expect(result.tokens.cache.write).toBe(300)
  })
})

itCompaction.instance(
  "keeps constraints, failures and restoration intact across three consecutive compactions",
  () => {
    const stub = llm()
    let captured = ""
    stub.push(reply("summary-1: always use pnpm", (input) => (captured = JSON.stringify(input.messages))))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const fs = yield* FSUtil.Service
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const spec = path.join(test.directory, "spec.md")
      yield* fs.writeWithDirs(spec, "SPEC_MARKER pnpm only\n")

      // Turn 1: a user constraint, a spec read, and a failed command.
      const u1 = yield* createUserMessage(session.id, "always use pnpm; deploy and report")
      const a1 = yield* createAssistantMessage(session.id, u1.id, test.directory)
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: a1.id,
        sessionID: session.id,
        type: "tool",
        tool: "read",
        callID: "c_read",
        state: {
          status: "completed",
          input: { filePath: spec },
          output: "read spec.md",
          title: "spec.md",
          metadata: { display: { type: "file", path: spec } },
          time: { start: 0, end: 1 },
        },
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: a1.id,
        sessionID: session.id,
        type: "tool",
        tool: "bash",
        callID: "c_deploy",
        state: {
          status: "completed",
          input: { command: "deploy" },
          output: "deploy failed\n",
          title: "deploy",
          metadata: { exit: 7 },
          time: { start: 0, end: 1 },
        },
      })

      const runCompaction = () =>
        Effect.gen(function* () {
          yield* createSummaryCompaction(session.id)
          const msgs = yield* MessageV2.filterCompactedEffect(session.id)
          const marker = msgs.findLast((m) => m.parts.some((p) => p.type === "compaction"))
          expect(marker).toBeDefined()
          const procExit = yield* Effect.exit(
            SessionCompaction.use.process({
              parentID: marker!.info.id,
              messages: msgs,
              sessionID: session.id,
              auto: false,
            }),
          )
          expect(Exit.isFailure(procExit)).toBe(false)
          return captured
        })

      const activeRestorations = () =>
        ssn.messages({ sessionID: session.id }).pipe(
          Effect.map((list) =>
            list
              .flatMap((m) => m.parts)
              .filter(
                (p): p is SessionV1.TextPart =>
                  p.type === "text" && p.text.startsWith(RESTORATION_SENTINEL) && !p.ignored,
              ),
          ),
        )

      const c1 = yield* runCompaction()
      expect(c1).toContain("always use pnpm")
      // the tool OUTPUT is "read spec.md"; the on-disk body (SPEC_MARKER) is
      // restored later from disk — deliberately different strings so the
      // restoration proves it re-read the current file version.
      expect(c1).toContain("read spec.md")
      expect(c1).toContain("[exit code: 7]")
      yield* SessionRestoration.apply({ sessionID: session.id })
      expect(yield* activeRestorations()).toHaveLength(1)

      // Rounds 2-3 create real compaction markers and feed filterCompacted
      // history into compaction.process so each round carries forward the
      // prior summary instead of re-reading raw pre-compaction history.
      stub.push(reply("summary-2: always use pnpm", (input) => (captured = JSON.stringify(input.messages))))
      yield* createUserMessage(session.id, "continue")
      const c2 = yield* runCompaction()
      expect(c2).toContain("<prior-summary>")
      expect(c2).toContain("summary-1: always use pnpm")
      expect(c2).toContain("continue")
      expect(c2).not.toContain("deploy failed")
      expect(c2).not.toBe(c1)
      yield* SessionRestoration.apply({ sessionID: session.id })
      expect(yield* activeRestorations()).toHaveLength(1)

      stub.push(reply("summary-3: always use pnpm", (input) => (captured = JSON.stringify(input.messages))))
      yield* createUserMessage(session.id, "wrap up")
      const c3 = yield* runCompaction()
      expect(c3).toContain("<prior-summary>")
      expect(c3).toContain("summary-2: always use pnpm")
      expect(c3).toContain("wrap up")
      expect(c3).not.toContain("deploy failed")
      expect(c3).not.toBe(c2)

      // Restoration after the third compaction: prior rounds are retired (G4),
      // the spec is re-read from disk (current version), and apply is idempotent.
      yield* SessionRestoration.apply({ sessionID: session.id })
      let restored = yield* activeRestorations()
      expect(restored).toHaveLength(1)
      expect(restored[0].text).toContain("SPEC_MARKER pnpm only")

      yield* SessionRestoration.apply({ sessionID: session.id })
      restored = yield* activeRestorations()
      expect(restored).toHaveLength(1)
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 20 }) }))
  },
  { git: true },
)

// The summary stub never echoes file or skill contents. An occurrence in the
// final model request must come from the retained tail or the new restoration.
describe("model context after restoration", () => {
  const projection = AppNodeBuilder.build(LayerNode.group([Agent.node, Skill.node, Config.node]))
  const wire = Effect.fnUntraced(function* (sessionID: SessionID) {
    const active = yield* MessageV2.filterCompactedEffect(sessionID)
    return JSON.stringify(yield* MessageV2.toModelMessagesEffect(active, defaultProvider.model))
  })

  const recordRead = Effect.fnUntraced(function* (assistant: SessionV1.Assistant, file: string) {
    const sessions = yield* SessionNs.Service
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: assistant.sessionID,
      messageID: assistant.id,
      type: "tool",
      tool: "read",
      callID: PartID.ascending(),
      state: {
        status: "completed",
        input: { filePath: file },
        title: file,
        output: "Previous version",
        metadata: { display: { type: "file", path: file } },
        time: { start: 0, end: 1 },
      },
    })
  })

  const recordSkill = Effect.fnUntraced(function* (assistant: SessionV1.Assistant, dir: string) {
    const fs = yield* FSUtil.Service
    const sessions = yield* SessionNs.Service
    yield* fs.writeWithDirs(
      path.join(dir, ".opencode", "skills", "fixture-skill", "SKILL.md"),
      "---\nname: fixture-skill\ndescription: Test fixture\n---\nloaded-fixture-skill-body",
    )
    const skills = yield* Skill.Service
    expect((yield* skills.get("fixture-skill"))?.content).toContain("loaded-fixture-skill-body")
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: assistant.sessionID,
      messageID: assistant.id,
      type: "tool",
      tool: "skill",
      callID: PartID.ascending(),
      state: {
        status: "completed",
        input: { name: "fixture-skill" },
        title: "fixture-skill",
        output: "Earlier skill revision",
        metadata: { name: "fixture-skill" },
        time: { start: 0, end: 1 },
      },
    })
  })

  const compact = Effect.fnUntraced(function* (sessionID: SessionID, overflow: boolean) {
    yield* SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto: true, overflow })
    const messages = yield* MessageV2.filterCompactedEffect(sessionID)
    const result = yield* SessionCompaction.use.process({
      sessionID,
      messages,
      parentID: messages.at(-1)!.info.id,
      auto: true,
      overflow,
    })
    expect(result).toBe("continue")
    yield* SessionRestoration.apply({ sessionID })
  })

  itCompaction.instance("a missing path below a replaced directory does not hide other recovered files", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const fs = yield* FSUtil.Service
      const dir = (yield* TestInstance).directory
      const session = yield* sessions.create({ permission: [{ permission: "read", pattern: "*", action: "allow" }] })
      const user = yield* createUserMessage(session.id, "inspect the two documents")
      const assistant = yield* createAssistantMessage(session.id, user.id, dir)
      const surviving = path.join(dir, "surviving.md")
      yield* fs.writeWithDirs(surviving, "still-present-after-rename")
      yield* recordRead(assistant, surviving)
      yield* recordRead(assistant, path.join(dir, "replaced", "child.md"))
      yield* fs.writeWithDirs(path.join(dir, "replaced"), "this name is now a regular file")
      yield* createCompactionMarker(session.id)
      const marker = (yield* sessions.messages({ sessionID: session.id })).at(-1)!
      yield* createSummaryAssistantMessage(session.id, marker.info.id, dir, "summary")
      yield* SessionRestoration.apply({ sessionID: session.id })
      expect(yield* wire(session.id)).toContain("still-present-after-rename")
    }).pipe(Effect.provide(projection)),
  )

  itCompaction.instance("an omitted errored assistant cannot supply a recovered file body", () => {
    const stub = llm()
    stub.push(reply("summary"))
    return Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const fs = yield* FSUtil.Service
      const dir = (yield* TestInstance).directory
      const session = yield* sessions.create({ permission: [{ permission: "read", pattern: "*", action: "allow" }] })
      const first = yield* createUserMessage(session.id, "inspect the document")
      const assistant = yield* createAssistantMessage(session.id, first.id, dir)
      const file = path.join(dir, "retained.md")
      yield* fs.writeWithDirs(file, "file-body-with-only-a-hidden-copy")
      yield* recordRead(assistant, file)
      const recent = yield* createUserMessage(session.id, "continue the review")
      const failed = yield* createAssistantMessage(session.id, recent.id, dir)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: session.id,
        messageID: failed.id,
        type: "text",
        text: "file-body-with-only-a-hidden-copy",
      })
      yield* sessions.updateMessage({
        ...failed,
        finish: "error",
        error: MessageV2.fromError(new Error("fixture stream failed"), { providerID: ref.providerID }),
      })
      yield* compact(session.id, false)
      expect(yield* wire(session.id)).toContain("file-body-with-only-a-hidden-copy")
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1 }) }), Effect.provide(projection))
  })

  for (const overflow of [false, true]) {
    itCompaction.instance(`two compactions preserve current file bodies (overflow replay=${overflow})`, () => {
      const stub = llm()
      stub.push(reply("first summary"))
      stub.push(reply("second summary"))
      return Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const fs = yield* FSUtil.Service
        const dir = (yield* TestInstance).directory
        const session = yield* sessions.create({ permission: [{ permission: "read", pattern: "*", action: "allow" }] })
        const first = yield* createUserMessage(session.id, "review the first file")
        const assistant = yield* createAssistantMessage(session.id, first.id, dir)
        const one = path.join(dir, "one.md")
        const two = path.join(dir, "two.md")
        yield* fs.writeWithDirs(one, "first-file-version-one")
        yield* recordRead(assistant, one)
        yield* createUserMessage(session.id, "continue the review")
        yield* compact(session.id, false)
        expect(yield* wire(session.id)).toContain("first-file-version-one")

        const continuation = MessageV2.latest(yield* sessions.messages({ sessionID: session.id })).user!
        const second = yield* createAssistantMessage(session.id, continuation.id, dir)
        if (overflow) yield* fs.writeWithDirs(one, "first-file-version-two")
        yield* fs.writeWithDirs(two, "second-file-current-version")
        yield* recordRead(second, two)
        yield* compact(session.id, overflow)

        const final = yield* wire(session.id)
        expect(final.match(/second-file-current-version/g) ?? []).toHaveLength(1)
        expect(final.match(overflow ? /first-file-version-two/g : /first-file-version-one/g) ?? []).toHaveLength(1)
        if (overflow) expect(final).not.toContain("first-file-version-one")
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1 }) }), Effect.provide(projection))
    })
  }

  itCompaction.instance(
    "files excluded by max_files leave their budget available to skills",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const fs = yield* FSUtil.Service
        const dir = (yield* TestInstance).directory
        const session = yield* sessions.create({ permission: [{ permission: "*", pattern: "*", action: "allow" }] })
        const user = yield* createUserMessage(session.id, "review the notes and skill")
        const assistant = yield* createAssistantMessage(session.id, user.id, dir)
        yield* recordSkill(assistant, dir)
        const file = path.join(dir, "recent.txt")
        yield* fs.writeWithDirs(file, "q".repeat(1024))
        yield* recordRead(assistant, file)
        yield* createCompactionMarker(session.id)
        const marker = (yield* sessions.messages({ sessionID: session.id })).at(-1)!
        yield* createSummaryAssistantMessage(session.id, marker.info.id, dir, "summary")
        yield* SessionRestoration.apply({ sessionID: session.id })
        const final = yield* wire(session.id)
        expect(final).toContain("loaded-fixture-skill-body")
        expect(final).not.toContain("q".repeat(1024))
      }).pipe(Effect.provide(projection)),
    { config: { compaction: { restoration: { max_files: 0, budget_tokens: 256 } } } },
  )

  for (const action of ["ask", "deny"] as const) {
    itCompaction.instance(`restoration honors current read and skill permissions (${action})`, () =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const fs = yield* FSUtil.Service
        const dir = (yield* TestInstance).directory
        const session = yield* sessions.create({ permission: [{ permission: "*", pattern: "*", action: "allow" }] })
        const user = yield* createUserMessage(session.id, "review the fixture notes")
        const assistant = yield* createAssistantMessage(session.id, user.id, dir)
        const allowed = path.join(dir, "allowed.txt")
        const limited = path.join(dir, "limited.txt")
        yield* fs.writeWithDirs(allowed, "permitted-update")
        yield* fs.writeWithDirs(limited, "limited-update")
        yield* recordRead(assistant, allowed)
        yield* recordRead(assistant, limited)
        yield* recordSkill(assistant, dir)
        yield* sessions.setPermission({
          sessionID: session.id,
          permission: [
            { permission: "read", pattern: "*", action: "allow" },
            { permission: "read", pattern: "*limited.txt", action },
            { permission: "skill", pattern: "fixture-skill", action },
          ],
        })
        yield* createCompactionMarker(session.id)
        const marker = (yield* sessions.messages({ sessionID: session.id })).at(-1)!
        yield* createSummaryAssistantMessage(session.id, marker.info.id, dir, "summary of the fixture notes")
        yield* SessionRestoration.apply({ sessionID: session.id })
        const final = yield* wire(session.id)
        expect(final).toContain("permitted-update")
        expect(final).not.toContain("limited-update")
        expect(final).not.toContain("loaded-fixture-skill-body")
      }).pipe(Effect.provide(projection)),
    )
  }

  itCompaction.instance(
    "PBT: every transition shows exactly one current revision of each tracked file",
    () => {
      const stub = llm()
      return Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const fs = yield* FSUtil.Service
        const dir = (yield* TestInstance).directory
        const run = Effect.runPromiseWith(
          yield* Effect.context<
            SessionNs.Service | SessionCompaction.Service | Agent.Service | Database.Service | FSUtil.Service
          >(),
        )
        const transition = FastCheck.record({
          overflow: FastCheck.boolean(),
          edits: FastCheck.subarray([0, 1]),
        })
        yield* Effect.promise(() =>
          FastCheck.assert(
            FastCheck.asyncProperty(FastCheck.array(transition, { minLength: 2, maxLength: 4 }), (steps) =>
              run(
                Effect.gen(function* () {
                  const session = yield* sessions.create({
                    permission: [{ permission: "read", pattern: "*", action: "allow" }],
                  })
                  const user = yield* createUserMessage(session.id, "inspect both files")
                  const assistant = yield* createAssistantMessage(session.id, user.id, dir)
                  const revisions = [0, 0]
                  const paths = [path.join(dir, "tracked-left.md"), path.join(dir, "tracked-right.md")]
                  for (const [i, file] of paths.entries()) {
                    yield* fs.writeWithDirs(file, `tracked-${i}-revision-0.`)
                    yield* recordRead(assistant, file)
                  }
                  yield* createUserMessage(session.id, "continue the review")
                  for (const step of [{ overflow: false, edits: [] }, ...steps]) {
                    for (const i of step.edits) {
                      revisions[i]++
                      yield* fs.writeWithDirs(paths[i]!, `tracked-${i}-revision-${revisions[i]}.`)
                    }
                    stub.push(reply("short fixture summary"))
                    yield* compact(session.id, step.overflow)
                    const visible = yield* wire(session.id)
                    for (const [i, latest] of revisions.entries()) {
                      const versions = Array.from(
                        visible.matchAll(new RegExp(`tracked-${i}-revision-(\\d+)\\.`, "g")),
                        (m) => Number(m[1]),
                      )
                      expect(versions).toEqual([latest])
                    }
                  }
                }),
              ),
            ),
            { seed: 0x5561, numRuns: 12 },
          ),
        )
      }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 1 }) }), Effect.provide(projection))
    },
    30_000,
  )
})

itCompaction.instance("a finished recovery never releases history outside both the summary and the active tail", () =>
  Effect.gen(function* () {
    const seen = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const stub = llm()
    stub.push(
      Stream.fail(
        new APICallError({
          message: "Prompt exceeds max length: 214000 tokens > 200000",
          url: "https://example.test",
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        }),
      ),
    )
    let summaryCount = 0
    stub.push((input) => {
      summaryCount = Array.from(JSON.stringify(input.messages).matchAll(/turn-(\d+)-body/g)).length
      return reply("compressed-prefix")(input).pipe(
        Stream.concat(
          Stream.fromEffect(
            Deferred.succeed(seen, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(LLMEvent.finish({ reason: "stop", usage: basicUsage() })),
            ),
          ),
        ),
      )
    })
    yield* Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const chat = yield* sessions.create({})
      const users = yield* Effect.forEach(
        Array.from({ length: 16 }, (_, i) => i),
        (i) => createUserMessage(chat.id, `turn-${i}-body` + "x".repeat(29999)),
      )
      yield* createSummaryCompaction(chat.id)
      const history = yield* sessions.messages({ sessionID: chat.id })
      const marker = history.at(-1)!
      const job = yield* SessionCompaction.use
        .process({ sessionID: chat.id, parentID: marker.info.id, messages: history, auto: false })
        .pipe(Effect.forkChild)
      yield* Deferred.await(seen).pipe(Effect.timeout("5 seconds"))
      const before = yield* MessageV2.filterCompactedEffect(chat.id)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(job)
      const after = yield* MessageV2.filterCompactedEffect(chat.id)
      const wanted = users.slice(summaryCount).map((u) => u.id)
      const mid = before.filter((m) => wanted.includes(m.info.id)).length
      const final = after.filter((m) => wanted.includes(m.info.id)).length
      expect(summaryCount).toBe(13)
      expect(final).toBe(3)
      expect(mid).toBe(wanted.length)
    }).pipe(
      withCompaction({
        llm: stub.llmLayer,
        provider: ProviderTest.fake({ model: createModel({ context: 220000, output: 20000 }) }),
        config: cfg({}),
      }),
    )
  }),
)

itCompaction.instance("a new compaction uses the latest summary when reading an overlapping legacy tail", () => {
  const stub = llm()
  let sent = ""
  stub.push(
    reply("third revision", (input) => {
      sent = JSON.stringify(input.messages)
    }),
  )
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const dir = (yield* TestInstance).directory
    const chat = yield* sessions.create({})
    const first = yield* createUserMessage(chat.id, "begin task")
    yield* createCompactionMarker(chat.id)
    const marker1 = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
    yield* createSummaryAssistantMessage(chat.id, marker1.info.id, dir, "obsolete-first-summary")
    yield* createUserMessage(chat.id, "keep working")
    yield* createCompactionMarker(chat.id)
    const marker2 = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
    const part = marker2.parts.find((p) => p.type === "compaction")!
    yield* sessions.updatePart({ ...part, tail_start_id: first.id })
    yield* createSummaryAssistantMessage(chat.id, marker2.info.id, dir, "latest-second-summary")
    yield* createCompactionMarker(chat.id)
    const active = yield* MessageV2.filterCompactedEffect(chat.id)
    expect(
      yield* SessionCompaction.use.process({
        sessionID: chat.id,
        parentID: active.at(-1)!.info.id,
        messages: active,
        auto: false,
      }),
    ).toBe("continue")
    expect(sent).toContain("latest-second-summary")
    expect(sent).not.toContain("obsolete-first-summary")
  }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 0 }) }))
})
itCompaction.instance(
  "a later ordinary compaction cannot reintroduce an image it priced as an overflow placeholder",
  () => {
    const stub = llm()
    stub.push(reply("first summary"))
    stub.push(reply("second summary"))
    return Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const chat = yield* ssn.create({})
      yield* createUserMessage(chat.id, "old " + "x".repeat(8000))
      yield* createUserMessage(chat.id, "optional recent context")
      const original = yield* createUserMessage(chat.id, "look at the attached file")
      const fid = PartID.ascending()
      const url = "data:image/png;base64," + "Q".repeat(15_000)
      yield* ssn.updatePart({
        id: fid,
        messageID: original.id,
        sessionID: chat.id,
        type: "file",
        filename: "fixture.png",
        mime: "image/png",
        url,
      })
      for (const overflow of [true, false]) {
        yield* SessionCompaction.use.create({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          auto: overflow,
          overflow,
          ...(overflow ? { protectedFrom: original.id } : {}),
        })
        const active = yield* MessageV2.filterCompactedEffect(chat.id)
        expect(
          yield* SessionCompaction.use.process({
            sessionID: chat.id,
            parentID: active.at(-1)!.info.id,
            messages: active,
            auto: overflow,
            overflow,
          }),
        ).toBe("continue")
        const after = yield* MessageV2.filterCompactedEffect(chat.id)
        const rep = after.find((m) => m.info.id === original.id)
        expect(after[1]?.info).toMatchObject({ n: 2 })
        expect(rep).toBeDefined()
        const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: original.id })
        expect(stored.parts.find((p) => p.id === fid)?.type).toBe("file")
        // The selector saw a tiny placeholder and retained this row within its
        // 1,000-token budget. Raw base64 here would exceed that budget on its own.
        const projected = JSON.stringify(yield* MessageV2.toModelMessagesEffect(after, defaultProvider.model))
        expect(projected.includes(url)).toBe(false)
        expect(projected).toContain("[Attached image/png: fixture.png]")
      }
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 2, preserve_recent_tokens: 1000 }) }))
  },
)

itCompaction.instance("usage-triggered continuation inherits configuration from the completed real user turn", () => {
  const stub = llm()
  stub.push(reply("usage summary"))
  return Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    const dir = (yield* TestInstance).directory
    const chat = yield* ssn.create({})
    yield* createUserMessage(chat.id, "old conversation")
    const u1 = yield* createUserMessage(chat.id, "current real input")
    const latest = yield* ssn.updateMessage({
      ...u1,
      model: { ...u1.model, variant: "high" },
      system: "scope from U1",
      tools: { glob: false },
      format: new SessionV1.OutputFormatText({ type: "text" }),
    })
    yield* createAssistantMessage(chat.id, u1.id, dir)
    // This is the marker emitted when a provider returns successful but high token usage.
    yield* SessionCompaction.use.create({ sessionID: chat.id, agent: "build", model: ref, auto: true, overflow: false })
    const active = yield* MessageV2.filterCompactedEffect(chat.id)
    expect(
      yield* SessionCompaction.use.process({
        sessionID: chat.id,
        parentID: active.at(-1)!.info.id,
        messages: active,
        auto: true,
        overflow: false,
      }),
    ).toBe("continue")
    const continuation = MessageV2.latest(yield* ssn.messages({ sessionID: chat.id })).user!
    expect(continuation.id).not.toBe(latest.id)
    expect(continuation).toMatchObject({
      model: latest.model,
      system: latest.system,
      tools: latest.tools,
      format: { type: latest.format?.type },
      agent: latest.agent,
    })
  }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 0 }) }))
})

itCompaction.instance("a newer actual input can remove the rejected request's fixed system overhead", () => {
  const stub = llm()
  stub.push(reply("older work"))
  return Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    const chat = yield* ssn.create({})
    yield* createUserMessage(chat.id, "older completed work")
    const u1 = yield* createUserMessage(chat.id, "U1 " + "a".repeat(9990))
    yield* ssn.updateMessage({ ...u1, system: "s".repeat(102_000) })
    // U1 alone plus the original fixed part fits 40k; the original request
    // could still be refused due to earlier history. U2 arrives before this
    // rejection's marker. Its small replacement system owns the next request.
    const u2 = yield* createUserMessage(chat.id, "U2 " + "b".repeat(12_000))
    yield* ssn.updateMessage({ ...u2, system: "short U2 system" })
    yield* SessionCompaction.use.create({
      sessionID: chat.id,
      agent: "build",
      model: ref,
      auto: true,
      overflow: true,
      protectedFrom: u1.id,
      fixedInputTokens: 34_000,
    })
    const active = yield* MessageV2.filterCompactedEffect(chat.id)
    const result = yield* SessionCompaction.use.process({
      sessionID: chat.id,
      parentID: active.at(-1)!.info.id,
      messages: active,
      auto: true,
      overflow: true,
    })
    expect(result).toBe("continue")
    const current = MessageV2.latest(yield* ssn.messages({ sessionID: chat.id })).user!
    expect(current.system).toBe("short U2 system")
  }).pipe(
    withCompaction({
      llm: stub.llmLayer,
      provider: ProviderTest.fake({ model: createModel({ context: 50_000, output: 10_000 }) }),
      config: cfg({ tail_turns: 0 }),
    }),
  )
})

itCompaction.instance("an over-budget required tool result fails without summarizing away the current turn", () => {
  const stub = llm()
  let calls = 0
  stub.push(reply("unexpected summary", () => calls++))
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const dir = (yield* TestInstance).directory
    const chat = yield* sessions.create({})
    yield* createUserMessage(chat.id, "older turn")
    const user = yield* createUserMessage(chat.id, "finish the work")
    const work = yield* createAssistantMessage(chat.id, user.id, dir)
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: chat.id,
      messageID: work.id,
      type: "tool",
      tool: "glob",
      callID: "finished-tool",
      state: {
        status: "completed",
        input: { pattern: "abc" },
        output: "large-result-".repeat(6000),
        metadata: {},
        title: "glob",
        time: { start: 1, end: 2 },
      },
    })
    const compact = yield* SessionCompaction.Service
    yield* compact.create({
      sessionID: chat.id,
      agent: "build",
      model: ref,
      auto: true,
      overflow: true,
      protectedFrom: user.id,
    })
    const rows = yield* MessageV2.filterCompactedEffect(chat.id)
    expect(
      yield* compact.process({
        sessionID: chat.id,
        parentID: rows.at(-1)!.info.id,
        messages: rows,
        auto: true,
        overflow: true,
      }),
    ).toBe("stop")
    expect(calls).toBe(0)
    const mid = rows.at(-1)!.info.id
    expect((yield* progressiveMarker(chat.id, mid)).exhausted?.reason).toBe(COMPACTION_EXHAUSTED_REASONS[0])
    expect(yield* runProgressive(chat.id, mid, true)).toBe("stop")
    expect(calls).toBe(0)
    expect((yield* progressiveMarker(chat.id, mid)).exhausted?.attempts).toBe(2)
    const view = yield* MessageV2.filterCompactedEffect(chat.id)
    expect(view.filter((m) => m.info.id === user.id || m.info.id === work.id).map((m) => m.info.id)).toEqual([
      user.id,
      work.id,
    ])
    expect((yield* sessions.messages({ sessionID: chat.id })).at(-1)?.info).toMatchObject({
      finish: "error",
      error: { name: "ContextOverflowError" },
    })
  }).pipe(
    withCompaction({
      llm: stub.llmLayer,
      provider: ProviderTest.fake({ model: createModel({ context: 20000, output: 8000 }) }),
    }),
  )
})

itCompaction.instance("automatic compaction caps optional replay when there are no pending inputs", () => {
  const stub = llm(reply("summary"))
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const compact = yield* SessionCompaction.Service
    const dir = (yield* TestInstance).directory
    const run = Effect.runPromiseWith(
      yield* Effect.context<SessionNs.Service | Database.Service | SessionCompaction.Service>(),
    )
    yield* Effect.promise(() =>
      FastCheck.assert(
        FastCheck.asyncProperty(
          FastCheck.array(FastCheck.integer({ min: 1, max: 6500 }), { minLength: 1, maxLength: 6 }),
          (costs) =>
            run(
              Effect.gen(function* () {
                const chat = yield* sessions.create({})
                yield* createUserMessage(chat.id, "p".repeat(30_000))
                const users = yield* Effect.forEach(costs, (tokens) =>
                  createUserMessage(chat.id, "x".repeat(3 * tokens)),
                )
                const finish = yield* createAssistantMessage(chat.id, users.at(-1)!.id, dir)
                stub.push(reply("summary"))
                yield* compact.create({ sessionID: chat.id, agent: "build", model: ref, auto: true })
                const rows = yield* MessageV2.filterCompactedEffect(chat.id)
                yield* compact.process({
                  sessionID: chat.id,
                  parentID: rows.at(-1)!.info.id,
                  messages: rows,
                  auto: true,
                })
                const view = yield* MessageV2.filterCompactedEffect(chat.id)
                // The 16k primary window allows 4k optional, below preserve_recent_tokens.
                // Each generated user contributes exactly its specified cost.
                const expected = users.filter((_, i) => costs.slice(i).reduce((sum, n) => sum + n, 0) <= 4000)
                const ids = [...expected.map((u) => u.id), finish.id]
                expect(view[1]?.info).toMatchObject({ n: ids.length })
                expect(view.slice(2, 2 + ids.length).map((m) => m.info.id)).toEqual(ids)
              }),
            ),
        ),
        { seed: 600702, numRuns: 12, examples: [[[6000, 6000, 6000]], [[1000, 3000]], [[3999, 2]]] },
      ),
    )
  }).pipe(
    withCompaction({
      llm: stub.llmLayer,
      provider: ProviderTest.fake({ model: createModel({ context: 20_000, output: 4_000 }) }),
      config: cfg({ preserve_recent_tokens: 12_000 }),
    }),
  )
})

itCompaction.instance(
  "later compactions keep media from in-flight arrivals and preserve the selected batch's placeholders",
  () => {
    const stub = llm()
    stub.push(reply("earlier work"))
    stub.push(reply("updated summary"))
    return Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const chat = yield* sessions.create({})
      yield* createUserMessage(chat.id, "old prefix " + "x".repeat(10_000))
      yield* createUserMessage(chat.id, "optional")
      const add = Effect.fnUntraced(function* (name: string, chars: number) {
        const msg = yield* createUserMessage(chat.id, name)
        const part = yield* sessions.updatePart({
          type: "file",
          id: PartID.ascending(),
          sessionID: chat.id,
          messageID: msg.id,
          filename: name + ".png",
          url: "data:image/png;base64," + "Q".repeat(chars),
          mime: "image/png",
        })
        return { msg, part }
      })
      const first = yield* add("first pending", 9000)
      const second = yield* add("last selected", 9000)
      const late = yield* add("arrived after selection", 32)
      const compact = yield* SessionCompaction.Service
      for (const overflow of [true, false]) {
        yield* compact.create({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          auto: overflow,
          overflow,
          ...(overflow ? { protectedFrom: first.msg.id, requestUserID: second.msg.id } : {}),
        })
        const snapshot = yield* MessageV2.filterCompactedEffect(chat.id)
        expect(
          yield* compact.process({
            sessionID: chat.id,
            parentID: snapshot.at(-1)!.info.id,
            messages: snapshot,
            auto: overflow,
            overflow,
          }),
        ).toBe("continue")
        const active = yield* MessageV2.filterCompactedEffect(chat.id)
        for (const item of [first, second, late]) {
          const row = active.find((m) => m.info.id === item.msg.id)
          const part = row?.parts.find((p) => p.id === item.part.id)
          if (item === late) expect(part).toMatchObject({ type: "file", url: item.part.url })
          if (item !== late) expect(part).toMatchObject({ type: "text", text: "[Attached image/png: " + item.part.filename + "]" })
      const saved = yield* MessageV2.get({ sessionID: chat.id, messageID: item.msg.id })
          expect(saved.parts.find((p) => p.id === item.part.id)).toMatchObject({ type: "file", url: item.part.url })
        }
      }
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 4, preserve_recent_tokens: 1500 }) }))
  },
)

itCompaction.instance(
  "preserves embedded truncated artifact hints from completed tool outputs even without metadata.outputPath",
  () => {
    const stub = llm()
    let captured = ""
    stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
    return Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* createUserMessage(session.id, "run codemode")
      const a1 = yield* createAssistantMessage(session.id, u1.id, test.directory)
      const artifact = "/tmp/opencode/embedded-codemode-err.txt"
      const output =
        "lead ".repeat(400) +
        `\nThe tool call failed; error output was truncated. Full output saved to: ${artifact}\n` +
        "Use Grep to search the full content or Read with offset/limit to view specific sections.\n" +
        "tail ".repeat(400)
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: a1.id,
        sessionID: session.id,
        type: "tool",
        tool: "execute",
        callID: "c_exec",
        state: {
          status: "completed",
          input: { code: "try { await tools.a.b() } catch (e) { return e.message }" },
          output,
          title: "execute",
          metadata: {},
          time: { start: 0, end: 1 },
        },
      })
      yield* createSummaryCompaction(session.id)
      const msgs = yield* MessageV2.filterCompactedEffect(session.id)
      const marker = msgs.findLast((m) => m.parts.some((p) => p.type === "compaction"))
      yield* SessionCompaction.use.process({
        parentID: marker!.info.id,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })
      expect(captured).toContain(`Full output saved to: ${artifact}`)
    }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 0 }) }))
  },
)

const progressiveMarker = Effect.fnUntraced(function* (sessionID: SessionID, markerID: MessageID) {
  const row = yield* MessageV2.get({ sessionID, messageID: markerID })
  const marker = row.parts.find((p) => p.type === "compaction")
  if (!marker) throw new Error("missing compaction marker")
  return marker
})
const runProgressive = Effect.fnUntraced(function* (sessionID: SessionID, parentID: MessageID, auto = false) {
  const service = yield* SessionCompaction.Service
  return yield* service.process({
    sessionID,
    parentID,
    auto,
    messages: yield* MessageV2.filterCompactedEffect(sessionID),
  })
})
function summaryInput(input: LLM.StreamInput) {
  const last = input.messages.at(-1)
  if (!last) return ""
  if (typeof last.content === "string") return last.content
  return last.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")
}
function refused() {
  return Stream.fail(
    new APICallError({
      url: "https://example.test",
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
      message: "Request exceeds limit: at least 10001 input tokens",
    }),
  )
}

itCompaction.instance("T1/T2 failed length attempts keep tool facts, omit failed reasoning and preserve SQLite", () => {
  const requests: string[] = []
  const stub = llm(reply("new complete summary", (input) => requests.push(String(summaryInput(input)))))
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const chat = yield* sessions.create({})
    yield* createUserMessage(chat.id, "first task")
    yield* createCompactionMarker(chat.id)
    const old = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!.info
    yield* createSummaryAssistantMessage(chat.id, old.id, "/tmp", "prior stable summary")
    const stored: MessageID[] = []
    const model = createModel({ context: 12000, output: 2000 })
    const toolArgument = "executed-input-".repeat(500)
    for (let i = 0; i < 8; i++) {
      const user = yield* createUserMessage(chat.id, "new input " + i)
      const a = yield* createAssistantMessage(chat.id, user.id, "/tmp")
      yield* sessions.updateMessage({ ...a, finish: "length", error: new SessionV1.OutputLengthError({}).toObject() })
      stored.push(a.id)
      yield* sessions.updatePart({
        type: "reasoning",
        sessionID: chat.id,
        messageID: a.id,
        id: PartID.ascending(),
        text: "PRIVATE_REASONING" + "r".repeat(24_000),
        time: { start: 0, end: 1 },
      })
      if (i === 7) {
        const empty = yield* createAssistantMessage(chat.id, user.id, "/tmp")
        yield* sessions.updateMessage({
          ...empty,
          finish: "length",
          error: new SessionV1.OutputLengthError({}).toObject(),
        })
        stored.push(empty.id)
      }
      if (i === 3) {
        yield* sessions.updatePart({
          type: "text",
          sessionID: chat.id,
          messageID: a.id,
          id: PartID.ascending(),
          text: "PARTIAL_ONLY_" + "p".repeat(FAILED_ASSISTANT_TEXT_MAX_CHARS),
        })
      }
      if (i !== 2) continue
      yield* sessions.updatePart({
        type: "text",
        sessionID: chat.id,
        messageID: a.id,
        id: PartID.ascending(),
        text: "t".repeat(9000),
      })
      yield* sessions.updatePart({
        type: "tool",
        sessionID: chat.id,
        messageID: a.id,
        id: PartID.ascending(),
        tool: "read",
        callID: "read-evidence",
        state: {
          status: "completed",
          input: { filePath: "evidence.v" },
          output: "completed-tool-fact",
          title: "read",
          metadata: {},
          time: { start: 0, end: 1 },
        },
      })
      yield* sessions.updatePart({
        type: "tool",
        sessionID: chat.id,
        messageID: a.id,
        id: PartID.ascending(),
        tool: "bash",
        callID: "failed-tool",
        state: {
          status: "error",
          input: { command: toolArgument },
          error: "failed-tool-fact",
          time: { start: 0, end: 1 },
        },
      })
    }
    const before = yield* Effect.forEach(stored, (messageID) => MessageV2.get({ sessionID: chat.id, messageID }))
    const history = yield* MessageV2.filterCompactedEffect(chat.id)
    const replay = yield* MessageV2.toModelMessagesEffect(history, model)
    expect(estimateMessages(replay)).toBeLessThan(usable({ cfg: {}, model }))
    expect(JSON.stringify(replay)).not.toContain("PRIVATE_REASONING")
    expect(JSON.stringify(replay)).toContain("completed-tool-fact")
    expect(JSON.stringify(replay)).not.toContain("PARTIAL_ONLY_")
    const partialIndex = history.findIndex((row) =>
      row.parts.some((part) => part.type === "text" && part.text.startsWith("PARTIAL_ONLY_")),
    )
    const group = history.slice(partialIndex - 1, partialIndex + 1)
    expect(group.map((m) => m.info.role)).toEqual(["user", "assistant"])
    const replayCost = estimateMessages(yield* MessageV2.toModelMessagesEffect(group, model))
    expect(replayCost).toBeLessThan(64)
    yield* createSummaryCompaction(chat.id)
    const marker = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
    const late = yield* createUserMessage(chat.id, "carry on")
    expect(yield* runProgressive(chat.id, marker.info.id, true)).toBe("continue")
    expect(requests).toHaveLength(1)
    const payload = requests[0]!
    for (const text of [
      "prior stable summary",
      "evidence.v",
      "completed-tool-fact",
      "failed-tool-fact",
      "...[truncated]",
    ])
      expect(payload).toContain(text)
    expect(payload.match(/\[1 failed assistant attempt\(s\) \(MessageOutputLengthError\) omitted\]/g)).toHaveLength(5)
    expect(payload.match(/\[2 failed assistant attempt\(s\) \(MessageOutputLengthError\) omitted\]/g)).toHaveLength(1)
    expect(payload).toContain(toolArgument)
    // The summary retains bounded partial text; replay omits this tool-free failed assistant.
    const serializedSize = (rows: SessionV1.WithParts[]) =>
      SessionCompaction.serializeUnits(rows)
        .map((unit) => unit.text)
        .join("\n\n").length
    const prefix = history.filter(MessageV2.isOriginal)
    const reduction = serializedSize(prefix) - serializedSize(prefix.filter((row) => !group.includes(row)))
    expect(payload).toContain("PARTIAL_ONLY_")
    expect(reduction).toBeGreaterThanOrEqual(FAILED_ASSISTANT_TEXT_MAX_CHARS)
    expect(Math.ceil(reduction / 3)).toBeGreaterThan(10 * replayCost)
    expect(payload).not.toContain("PRIVATE_REASONING")
    expect(payload).not.toContain("t".repeat(FAILED_ASSISTANT_TEXT_MAX_CHARS + 1))
    expect(yield* Effect.forEach(stored, (messageID) => MessageV2.get({ sessionID: chat.id, messageID }))).toEqual(
      before,
    )
    const active = yield* MessageV2.filterCompactedEffect(chat.id)
    expect(active[1]?.info).toMatchObject({ finish: "stop", n: 0 })
    expect(active[2]?.info.id).toBe(late.id)
    expect(active.at(-1)?.parts.some((p) => p.type === "text" && p.metadata?.compaction_continue)).toBe(true)
  }).pipe(
    withCompaction({
      llm: stub.llmLayer,
      provider: ProviderTest.fake({ model: createModel({ context: 12000, output: 2000 }) }),
      config: cfg({ tail_turns: 0 }),
    }),
  )
})

for (const field of ["user", "tool", "reasoning"] as const) {
  itCompaction.instance(`T4 a single oversized ${field} field survives progressive folding`, () => {
    const payloads: string[] = []
    const stub = llm(reply("rolling result", (i) => payloads.push(String(summaryInput(i)))))
    return Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const chat = yield* sessions.create({})
      const source = "始" + "x😀".repeat(25000) + "末"
      const u = yield* createUserMessage(chat.id, field === "user" ? source : "context")
      if (field !== "user") {
        const a = yield* createAssistantMessage(chat.id, u.id, "/tmp")
        const base = { sessionID: chat.id, messageID: a.id, id: PartID.ascending() }
        if (field === "tool")
          yield* sessions.updatePart({
            ...base,
            type: "tool",
            tool: "bash",
            callID: "big",
            state: {
              status: "completed",
              input: { command: source },
              output: "ok",
              title: "ok",
              metadata: {},
              time: { start: 0, end: 1 },
            },
          })
        if (field === "reasoning")
          yield* sessions.updatePart({ ...base, type: "reasoning", text: source, time: { start: 0, end: 1 } })
      }
      yield* createSummaryCompaction(chat.id)
      const m = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
      expect(yield* runProgressive(chat.id, m.info.id)).toBe("continue")
      expect(payloads.length).toBeGreaterThan(2)
      const context = payloads.map((p) => p.match(/<conversation>\n([\s\S]*?)\n<\/conversation>/)?.[1] ?? "")
      expect(context.map((c) => c.replace(/\[Continuation of [^\n]+\]\n/g, "")).join("")).toContain(source)
      for (const p of payloads) expect(Math.ceil(p.length / 3)).toBeLessThanOrEqual(10000)
      expect(payloads.at(-1)).toContain("<prior-summary>")
      expect((yield* progressiveMarker(chat.id, m.info.id)).checkpoint).toBeUndefined()
    }).pipe(
      withCompaction({
        llm: stub.llmLayer,
        provider: ProviderTest.fake({ model: createModel({ context: 12000, output: 2000 }) }),
        config: cfg({ tail_turns: 0 }),
      }),
    )
  })
}

itCompaction.instance(
  "T5/T6b/T9 checkpoint survives interruption, transient failure and fork before final settlement",
  () => {
    const reqs: string[] = []
    const stub = llm(reply("rolled summary", (i) => reqs.push(String(summaryInput(i)))))
    return Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const chat = yield* sessions.create({})
      const first = yield* createUserMessage(chat.id, "first old field " + "😀abc".repeat(30000))
      const retained = yield* createUserMessage(chat.id, "recent")
      yield* createSummaryCompaction(chat.id)
      const m = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
      const gate = yield* Deferred.make<void>()
      stub.push(reply("first saved chunk", (i) => reqs.push(String(summaryInput(i)))))
      stub.push(() => Stream.fromEffect(Deferred.succeed(gate, undefined).pipe(Effect.andThen(Effect.never))))
      const fiber = yield* runProgressive(chat.id, m.info.id).pipe(Effect.forkChild)
      yield* Deferred.await(gate)
      const late = yield* createUserMessage(chat.id, "arrived while folding")
      const cp = (yield* progressiveMarker(chat.id, m.info.id)).checkpoint!
      expect(cp).toMatchObject({
        head_end_message_id: first.id,
        last_message_id: first.id,
        chunks_completed: 1,
        summary: "first saved chunk",
      })
      expect(cp.last_char_offset).toBeGreaterThan(0)
      expect(
        (yield* sessions.messages({ sessionID: chat.id })).some(
          (row) => row.info.role === "assistant" && row.info.summary,
        ),
      ).toBe(false)
      yield* Fiber.interrupt(fiber)
      let marker = yield* progressiveMarker(chat.id, m.info.id)
      expect(marker.checkpoint).toEqual(cp)
      expect(marker.exhausted).toBeUndefined()
      const copy = yield* sessions.fork({ sessionID: chat.id })
      const copied = yield* sessions.messages({ sessionID: copy.id })
      const copiedPart = copied.flatMap((m) => m.parts).find((p) => p.type === "compaction")
      expect(copiedPart?.checkpoint).toMatchObject({
        last_message_id: copied[0]!.info.id,
        head_end_message_id: copied[0]!.info.id,
        summary: cp.summary,
      })
      expect(copied[0]?.info.id).not.toBe(first.id)
      stub.push((input) => {
        expect(String(summaryInput(input))).toContain(`UTF-16 ${cp.last_char_offset}..`)
        return Stream.fail(
          new APICallError({
            url: "https://example.test",
            requestBodyValues: {},
            statusCode: 503,
            message: "service unavailable",
            isRetryable: true,
          }),
        )
      })
      expect(yield* runProgressive(chat.id, m.info.id)).toBe("stop")
      marker = yield* progressiveMarker(chat.id, m.info.id)
      expect(marker.checkpoint).toEqual(cp)
      expect(marker.exhausted).toBeUndefined()
      expect(yield* runProgressive(chat.id, m.info.id)).toBe("continue")
      expect(reqs[1]).toContain(`UTF-16 ${cp.last_char_offset}..`)
      expect(reqs.join("")).not.toContain("arrived while folding")
      const view = yield* MessageV2.filterCompactedEffect(chat.id)
      expect(view.map((m) => m.info.id)).toEqual([m.info.id, view[1]!.info.id, retained.id, late.id])
      expect(view[1]?.info).toMatchObject({ finish: "stop", n: 1 })
      expect((yield* progressiveMarker(chat.id, m.info.id)).checkpoint).toBeUndefined()
    }).pipe(
      withCompaction({
        llm: stub.llmLayer,
        provider: ProviderTest.fake({ model: createModel({ context: 12000, output: 2000 }) }),
        config: cfg({ tail_turns: 1, preserve_recent_tokens: 100 }),
      }),
    )
  },
)

itCompaction.instance("T6/T9 exhausted markers short-circuit across arrivals and reopen on a budget change", () => {
  const logs: unknown[] = []
  let calls = 0
  const model = createModel({ context: 12000, output: 2000 })
  const stub = llm((i) => {
    calls++
    return model.limit.context === 12000 ? refused() : reply("complete")(i)
  })
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const chat = yield* sessions.create({})
    yield* createUserMessage(chat.id, "DO_NOT_LOG_THIS" + "u".repeat(11000))
    yield* createSummaryCompaction(chat.id)
    const m = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
    expect(yield* runProgressive(chat.id, m.info.id)).toBe("stop")
    const failed = yield* progressiveMarker(chat.id, m.info.id)
    expect(COMPACTION_EXHAUSTED_REASONS).toContain(failed.exhausted!.reason)
    expect(failed.exhausted!.message).not.toContain("DO_NOT_LOG_THIS")
    const count = calls
    expect(count).toBeGreaterThan(1)
    expect(count).toBeLessThanOrEqual(1 + 5 + MAX_OVERFLOW_SHRINKS_PER_CHUNK + 1)
    const before = (yield* sessions.messages({ sessionID: chat.id })).filter((m) => m.info.role === "assistant")
    yield* createUserMessage(chat.id, "same model")
    expect(yield* runProgressive(chat.id, m.info.id)).toBe("stop")
    expect(calls).toBe(count)
    expect((yield* progressiveMarker(chat.id, m.info.id)).exhausted?.attempts).toBe(2)
    expect((yield* sessions.messages({ sessionID: chat.id })).filter((m) => m.info.role === "assistant")).toEqual(
      before,
    )
    const fork = yield* sessions.fork({ sessionID: chat.id })
    expect(
      (yield* sessions.messages({ sessionID: fork.id })).flatMap((m) => m.parts).find((p) => p.type === "compaction")
        ?.exhausted,
    ).toBeUndefined()
    model.limit.context = 100000
    expect(yield* runProgressive(chat.id, m.info.id)).toBe("continue")
    expect((yield* progressiveMarker(chat.id, m.info.id)).exhausted).toBeUndefined()
    const diagnostics = logs.filter((m) => Array.isArray(m) && typeof m[0] === "string" && m[0].startsWith("summary "))
    expect(diagnostics).toContainEqual([
      "summary progressive recovery",
      {
        markerID: m.info.id,
        mode: COMPACTION_RECOVERY_MODES[2],
        chunksCompleted: 0,
        retainedCount: 0,
        headCount: 1,
        mandatoryCount: 0,
      },
    ])
    const serialized = JSON.stringify(diagnostics)
    for (const key of ["originalSize", "hardLimit", "gapSource", "verdict", "unitIndex", "reason"]) expect(serialized).toContain(key)
    expect(serialized).not.toContain("DO_NOT_LOG_THIS")
  }).pipe(
    withCompaction({ llm: stub.llmLayer, provider: ProviderTest.fake({ model }), config: cfg({ tail_turns: 0 }) }),
    Effect.provide(
      Logger.layer([
        Logger.make((o) => {
          logs.push(o.message)
        }),
      ]),
    ),
  )
})

itCompaction.instance("T7 unknown model limit probes once then recovers through smaller chunks", () => {
  const sizes: number[] = []
  const stub = llm((i) => {
    const size = Math.ceil(String(summaryInput(i)).length / 3)
    sizes.push(size)
    return size > 6000 ? refused() : reply("folded")(i)
  })
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const chat = yield* sessions.create({})
    yield* createUserMessage(chat.id, "u".repeat(140000))
    yield* createSummaryCompaction(chat.id)
    const m = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
    expect(yield* runProgressive(chat.id, m.info.id)).toBe("continue")
    expect(sizes[0]).toBeGreaterThan(UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS)
    expect(sizes[1]).toBeLessThanOrEqual(UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS)
    expect(sizes.at(-1)).toBeLessThanOrEqual(6000)
  }).pipe(
    withCompaction({
      llm: stub.llmLayer,
      provider: ProviderTest.fake({ model: createModel({ context: 0, output: 1000 }) }),
      config: cfg({ tail_turns: 0 }),
    }),
  )
})

itCompaction.instance(
  "T5 the real prompt loop restores and answers once after a multi-request summary",
  () =>
    Effect.gen(function* () {
      const server = yield* TestLLMServer
      const dir = (yield* TestInstance).directory
      const sessions = yield* SessionNs.Service
      const config = testProviderConfig(server.url)
      yield* Effect.promise(() =>
        Bun.write(
          path.join(dir, "opencode.json"),
          JSON.stringify({
            ...config,
            model: "test/test-model",
            compaction: { tail_turns: 0 },
            provider: {
              test: {
                ...config.provider.test,
                models: {
                  "test-model": {
                    ...config.provider.test.models["test-model"],
                    limit: { context: 60000, output: 5000 },
                  },
                },
              },
            },
          }),
        ),
      )
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const u = yield* createUserMessage(chat.id, "original-prefix " + "😀abc".repeat(90000))
      const a = yield* createAssistantMessage(chat.id, u.id, dir)
      const file = path.join(dir, "verified.txt")
      yield* Effect.promise(() => Bun.write(file, "RESTORED_AFTER_ALL_CHUNKS"))
      yield* sessions.updatePart({
        type: "tool",
        tool: "read",
        callID: "prior-read",
        sessionID: chat.id,
        messageID: a.id,
        id: PartID.ascending(),
        state: {
          status: "completed",
          title: "read",
          input: { filePath: file },
          output: "previous file body",
          metadata: { display: { path: file, type: "file" } },
          time: { start: 0, end: 1 },
        },
      })

      // The previous tool result was consumed by a separate, terminal working turn.
      yield* createAssistantMessage(chat.id, u.id, dir)
      const response = yield* requestInDirectory(`/session/${chat.id}/message`, dir, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "build",
          model: ref,
          parts: [{ type: "text", text: "Please continue my task" }],
        }),
      })
      expect(response.status).toBe(200)
      expect(yield* response.json).toMatchObject({
        info: { role: "assistant", finish: "stop" },
        parts: expect.arrayContaining([expect.objectContaining({ type: "text", text: "ok" })]),
      })
      const hits = (yield* server.hits).map((hit) => JSON.stringify(hit.body))
      expect(hits.filter((text) => text.includes("<conversation>")).length).toBeGreaterThan(1)
      expect(hits.filter((text) => text.includes("RESTORED_AFTER_ALL_CHUNKS"))).toHaveLength(1)
      expect(hits.at(-1)).toContain("Please continue my task")
      const rows = yield* sessions.messages({ sessionID: chat.id })
      expect(
        rows.filter((row) => row.info.role === "assistant" && row.info.summary && row.info.finish === "stop"),
      ).toHaveLength(1)
      expect(
        rows
          .flatMap((row) => row.parts)
          .filter((p) => p.type === "text" && p.metadata?.kind === "compaction_restoration"),
      ).toHaveLength(1)
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(httpApiLayer)),
  30_000,
)

itCompaction.instance("T5 dirty checkpoints restart from original content and fork drops excluded anchors", () => {
  const calls: string[] = []
  const stub = llm(reply("fresh summary", (i) => calls.push(summaryInput(i))))
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const chat = yield* sessions.create({})
    const source = yield* createUserMessage(chat.id, "original prefix 😀")
    yield* createSummaryCompaction(chat.id)
    const m = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
    const late = yield* createUserMessage(chat.id, "new after marker")
    const marker = yield* progressiveMarker(chat.id, m.info.id)
    const cp = {
      head_end_message_id: source.id,
      last_message_id: late.id,
      last_char_offset: 1,
      summary: "STALE_CHECKPOINT",
      chunks_completed: 1,
      effective_budget: 4096,
      updated: Date.now(),
    }
    yield* sessions.updatePart({ ...marker, checkpoint: cp })
    const fork = yield* sessions.fork({ sessionID: chat.id, messageID: late.id })
    const forkPart = (yield* sessions.messages({ sessionID: fork.id }))
      .flatMap((r) => r.parts)
      .find((p) => p.type === "compaction")
    expect(forkPart?.type).toBe("compaction")
    expect(forkPart?.checkpoint).toBeUndefined()
    expect(yield* runProgressive(chat.id, m.info.id)).toBe("continue")
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain("original prefix")
    expect(calls[0]).not.toContain("STALE_CHECKPOINT")
    expect(calls[0]).not.toContain("new after marker")
  }).pipe(withCompaction({ llm: stub.llmLayer, config: cfg({ tail_turns: 0 }) }))
})

for (const reduces of [true, false]) {
  itCompaction.instance(`rolling summary gets one bounded recondensation (shrinks: ${reduces})`, () => {
    const model = createModel({ context: 12000, output: 2000 })
    let condensations = 0
    const stub = llm((req) => {
      const text = summaryInput(req)
      if (text.startsWith("Condense this prior summary")) {
        condensations++
        return reply(reduces ? "compact prior" : "x".repeat(10500))(req)
      }
      // In the shrinking case the next intermediate result fills the same budget again.
      return reply(reduces && condensations === 1 ? "x".repeat(10500) : "ordinary chunk summary")(req)
    })
    return Effect.gen(function* () {
      const sessions = yield* SessionNs.Service
      const chat = yield* sessions.create({})
      const first = yield* createUserMessage(chat.id, "already folded")
      if (reduces) yield* createUserMessage(chat.id, "next fact ".repeat(730))
      const last = yield* createUserMessage(chat.id, reduces ? "last fact ".repeat(730) : "remaining facts")
      yield* createSummaryCompaction(chat.id)
      const mid = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!.info.id
      const marker = yield* progressiveMarker(chat.id, mid)
      yield* sessions.updatePart({
        ...marker,
        checkpoint: {
          head_end_message_id: last.id,
          last_message_id: first.id,
          summary: "x".repeat(10500),
          chunks_completed: 1,
          effective_budget: 3700,
          updated: 0,
        },
      })
      expect(yield* runProgressive(chat.id, mid)).toBe(reduces ? "continue" : "stop")
      expect(condensations).toBe(reduces ? 2 : 1)
      const saved = yield* progressiveMarker(chat.id, mid)
      if (reduces) {
        expect(saved.checkpoint).toBeUndefined()
        return
      }
      expect(saved.checkpoint?.chunks_completed).toBe(1)
      expect(saved.exhausted?.reason).toBe(COMPACTION_EXHAUSTED_REASONS[3])
      model.limit.context = 50_000
      expect(yield* runProgressive(chat.id, mid)).toBe("continue")
      expect(condensations).toBe(1)
      expect((yield* progressiveMarker(chat.id, mid)).checkpoint).toBeUndefined()
    }).pipe(
      withCompaction({ llm: stub.llmLayer, provider: ProviderTest.fake({ model }), config: cfg({ tail_turns: 0 }) }),
    )
  })
}

itCompaction.instance("T6 a persisted chunk limit stops before another provider request", () => {
  const model = createModel({ context: 12000, output: 2000 })
  let calls = 0
  const stub = llm((input) => {
    calls++
    return reply("unexpected")(input)
  })
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const chat = yield* sessions.create({})
    const first = yield* createUserMessage(chat.id, "folded")
    const last = yield* createUserMessage(chat.id, "remaining")
    yield* createSummaryCompaction(chat.id)
    const mid = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!.info.id
    const marker = yield* progressiveMarker(chat.id, mid)
    yield* sessions.updatePart({
      ...marker,
      checkpoint: {
        head_end_message_id: last.id,
        last_message_id: first.id,
        summary: "prior",
        chunks_completed: MAX_TOTAL_CHUNKS_PER_MARKER,
        updated: Date.now(),
      },
    })
    expect(yield* runProgressive(chat.id, mid)).toBe("stop")
    expect(calls).toBe(0)
    expect((yield* progressiveMarker(chat.id, mid)).exhausted?.reason).toBe(COMPACTION_EXHAUSTED_REASONS[4])
    expect(yield* runProgressive(chat.id, mid)).toBe("stop")
    expect(calls).toBe(0)
    model.limit.context = 50000
    expect(yield* runProgressive(chat.id, mid)).toBe("continue")
    expect(calls).toBe(1)
  }).pipe(
    withCompaction({ llm: stub.llmLayer, provider: ProviderTest.fake({ model }), config: cfg({ tail_turns: 0 }) }),
  )
})

itCompaction.instance("T3 one legal below-target candidate can settle without progressive folding", () => {
  const groups: number[] = []
  const diagnostics: unknown[] = []
  const stub = llm((input) => {
    const n = Array.from(summaryInput(input).matchAll(/SMALL_GROUP_/g)).length
    groups.push(n)
    return n > 2 ? Stream.fail(new Error("Prompt exceeds max length")) : reply("shorter candidate accepted")(input)
  })
  return Effect.gen(function* () {
    const sessions = yield* SessionNs.Service
    const chat = yield* sessions.create({})
    for (let i = 0; i < 5; i++) yield* createUserMessage(chat.id, "SMALL_GROUP_" + i + "x".repeat(32000))
    yield* createSummaryCompaction(chat.id)
    const marker = (yield* sessions.messages({ sessionID: chat.id })).at(-1)!
    expect(yield* runProgressive(chat.id, marker.info.id)).toBe("continue")
    expect(groups).toEqual([4, 2])
    expect(yield* retainedCount(chat.id)).toBe(3)
    const candidates = diagnostics.filter((entry) => Array.isArray(entry) && entry[0] === "summary recovery candidate")
    expect(candidates).toEqual([
      ["summary recovery candidate", expect.objectContaining({ start: 3, verdict: COMPACTION_CANDIDATE_VERDICTS[1] })],
      ["summary recovery candidate", expect.objectContaining({ start: 2, verdict: COMPACTION_CANDIDATE_VERDICTS[0] })],
    ])
    expect(diagnostics).toContainEqual([
      "summary recovery complete",
      {
        markerID: marker.info.id,
        mode: COMPACTION_RECOVERY_MODES[1],
        chunksCompleted: 1,
        headCount: 2,
        retainedCount: 3,
        mandatoryCount: 0,
      },
    ])
  }).pipe(
    withCompaction({
      llm: stub.llmLayer,
      provider: ProviderTest.fake({ model: createModel({ context: 1000000, output: 20000 }) }),
      config: cfg({ tail_turns: 3 }),
    }),
    Effect.provide(
      Logger.layer([
        Logger.make((entry) => {
          diagnostics.push(entry.message)
        }),
      ]),
    ),
  )
})

itCompaction.instance(
  "T11 first working request after compaction replays the failed tail's completed tool",
  () =>
    Effect.gen(function* () {
      const server = yield* TestLLMServer
      const dir = (yield* TestInstance).directory
      const sessions = yield* SessionNs.Service
      yield* Effect.promise(() =>
        Bun.write(
          path.join(dir, "opencode.json"),
          JSON.stringify({
            ...testProviderConfig(server.url),
            model: "test/test-model",
            compaction: { tail_turns: 1 },
          }),
        ),
      )
      const chat = yield* sessions.create({ title: "Pinned" })
      const older = yield* createUserMessage(chat.id, "T11_OLDER_PREFIX")
      yield* createAssistantMessage(chat.id, older.id, dir)
      const recent = yield* createUserMessage(chat.id, "T11_RECENT_TURN")
      const failed = yield* createAssistantMessage(chat.id, recent.id, dir)
      yield* sessions.updateMessage({
        ...failed,
        finish: "length",
        error: new SessionV1.OutputLengthError({}).toObject(),
      })
      const ids = { sessionID: chat.id, messageID: failed.id }
      yield* sessions.updatePart({
        ...ids,
        type: "tool",
        id: PartID.ascending(),
        tool: "bash",
        callID: "call_t11_completed",
        state: {
          status: "completed",
          input: { command: "echo evidence" },
          output: "T11_UNIQUE_RESULT",
          title: "evidence",
          metadata: {},
          time: { start: 1, end: 2 },
        },
      })
      yield* sessions.updatePart({
        ...ids,
        type: "reasoning",
        id: PartID.ascending(),
        text: "T11_PRIVATE_REASONING".repeat(2000),
        time: { start: 3, end: 4 },
      })

      yield* server.text("T11_SUMMARY")
      const post = (endpoint: string, body: unknown) =>
        requestInDirectory(`/session/${chat.id}/${endpoint}`, dir, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const summary = yield* post("summarize", { ...ref, auto: false })
      expect(summary.status).toBe(200)
      expect(yield* summary.json).toBe(true)
      const first = yield* server.hits
      expect(first).toHaveLength(1)
      const prefix = JSON.stringify(first[0]!.body)
      expect(prefix).toContain("T11_OLDER_PREFIX")
      for (const marker of ["T11_RECENT_TURN", "T11_UNIQUE_RESULT", "T11_PRIVATE_REASONING"])
        expect(prefix).not.toContain(marker)
      const active = yield* MessageV2.filterCompactedEffect(chat.id)
      expect(active[1]?.info).toMatchObject({ role: "assistant", summary: true, n: 2 })
      expect(active.slice(2).map((row) => row.info.id)).toEqual([recent.id, failed.id])

      yield* server.text("work resumed")
      const response = yield* post("message", {
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "Continue T11" }],
      })
      expect(response.status).toBe(200)
      expect(yield* response.json).toMatchObject({ info: { role: "assistant", finish: "stop" } })
      const hits = yield* server.hits
      expect(hits).toHaveLength(2)
      const body = hits[1]!.body
      expect(body.messages).toContainEqual(
        expect.objectContaining({
          role: "assistant",
          tool_calls: expect.arrayContaining([
            expect.objectContaining({ id: "call_t11_completed", function: expect.objectContaining({ name: "bash" }) }),
          ]),
        }),
      )
      expect(body.messages).toContainEqual(
        expect.objectContaining({ role: "tool", tool_call_id: "call_t11_completed", content: "T11_UNIQUE_RESULT" }),
      )
      expect(JSON.stringify(body)).toContain("T11_SUMMARY")
      expect(JSON.stringify(body)).not.toContain("T11_PRIVATE_REASONING")
    }).pipe(Effect.provide(TestLLMServer.layer), Effect.provide(httpApiLayer)),
  30_000,
)
