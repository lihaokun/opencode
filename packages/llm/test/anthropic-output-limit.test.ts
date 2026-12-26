import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { LLM, Message } from "../src"
import { Auth, LLMClient } from "../src/route"
import { AnthropicMessages } from "../src/protocols/anthropic-messages"
import type { AnthropicMessagesBody } from "../src/protocols/anthropic-messages"
import { it } from "./lib/effect"

// Anthropic Messages requires max_tokens on every request. When opencode's
// native path hands down an unknown output limit (0, the "no metadata" shape
// from opencode#98), the protocol must fall back to its declared adapter
// default (4096) — `?? 4096` alone does not fire because 0 is not nullish.
// Provider facades pass limits as a top-level route.with field, which lands
// in route.defaults.limits (client.ts destructures the patch rest).
const anthropicRoute = (limitsOutput: number | undefined) =>
  AnthropicMessages.route.with({
    endpoint: { baseURL: "https://api.anthropic.test/v1/" },
    auth: Auth.header("x-api-key", "test"),
    ...(limitsOutput === undefined ? {} : { limits: { output: limitsOutput } }),
  })

const prepare = (limitsOutput: number | undefined, budgetTokens?: number) => {
  const model = anthropicRoute(limitsOutput).model({ id: "custom-anthropic-model" })
  return LLMClient.prepare<AnthropicMessagesBody>(
    LLM.request({
      model,
      system: "You are concise.",
      messages: [Message.user("hi")],
      ...(budgetTokens === undefined
        ? {}
        : { providerOptions: { anthropic: { thinking: { type: "enabled", budgetTokens } } } }),
    }),
  )
}

describe("AnthropicMessages output limit fallback", () => {
  it.effect("omitted maxTokens with limits.output = 0 sends 4096, not 0 (#98)", () =>
    Effect.gen(function* () {
      const prepared = yield* prepare(0)
      expect(prepared.body.max_tokens).toBe(4096)
      expect(prepared.body.thinking).toBeUndefined()
    }),
  )

  it.effect("omitted maxTokens without limits still sends 4096", () =>
    Effect.gen(function* () {
      const prepared = yield* prepare(undefined)
      expect(prepared.body.max_tokens).toBe(4096)
    }),
  )

  it.effect("explicit generation maxTokens wins over the fallback", () =>
    Effect.gen(function* () {
      const model = anthropicRoute(0).model({ id: "custom-anthropic-model" })
      const prepared = yield* LLMClient.prepare<AnthropicMessagesBody>(
        LLM.request({
          model,
          system: "You are concise.",
          messages: [Message.user("hi")],
          generation: { maxTokens: 8_192 },
        }),
      )
      expect(prepared.body.max_tokens).toBe(8_192)
    }),
  )

  // Anthropic rejects max_tokens <= budget_tokens. The unknown-limit fallback
  // must therefore grow with the thinking budget, matching the AI SDK adapter
  // (4096 + budget for unknown models) — a bare 4096 would be a guaranteed 400.
  it.effect("unknown limit adds the thinking budget on top of the 4096 fallback (#105)", () =>
    Effect.gen(function* () {
      const prepared = yield* prepare(0, 16_000)
      expect(prepared.body.max_tokens).toBe(16_000 + 4_096)
      expect(prepared.body.thinking).toEqual({ type: "enabled", budget_tokens: 16_000 })
    }),
  )

  it.effect("unknown limit with a sub-4096 budget still clears budget_tokens", () =>
    Effect.gen(function* () {
      const prepared = yield* prepare(0, 1_024)
      expect(prepared.body.max_tokens).toBe(1_024 + 4_096)
    }),
  )

  // `limits` absent altogether (Anthropic.model(...) without route.with limits)
  // used to collapse into the 4096 default before the budget check, so a
  // budget of 16000 went out with max_tokens 4096 — a guaranteed 400.
  it.effect("missing limits with a thinking budget also grows the fallback (#105)", () =>
    Effect.gen(function* () {
      const prepared = yield* prepare(undefined, 16_000)
      expect(prepared.body.max_tokens).toBe(16_000 + 4_096)
    }),
  )

  it.effect("non-positive generation maxTokens falls back instead of writing 0 (#105)", () =>
    Effect.gen(function* () {
      const model = anthropicRoute(0).model({ id: "custom-anthropic-model" })
      const prepared = yield* LLMClient.prepare<AnthropicMessagesBody>(
        LLM.request({
          model,
          system: "You are concise.",
          messages: [Message.user("hi")],
          generation: { maxTokens: 0 },
        }),
      )
      expect(prepared.body.max_tokens).toBe(4096)
    }),
  )

  it.effect("known limit is passed through untouched even with a thinking budget", () =>
    Effect.gen(function* () {
      const prepared = yield* prepare(64_000, 16_000)
      expect(prepared.body.max_tokens).toBe(64_000)
    }),
  )
})
