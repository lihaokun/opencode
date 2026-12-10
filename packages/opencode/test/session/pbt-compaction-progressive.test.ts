import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { FastCheck } from "effect/testing"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { CompactionExhaustedReason } from "@opencode-ai/schema/session-v1"
import { isContextOverflow } from "@opencode-ai/llm"
import { ProviderTest } from "../fake/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { isHiddenFailedAssistant, serializeUnits } from "../../src/session/compaction"
import { MessageV2 } from "../../src/session/message-v2"
import {
  COMPACTION_EXHAUSTED_REASONS,
  FAILED_ASSISTANT_TEXT_MAX_CHARS,
  MAX_TOTAL_CHUNKS_PER_MARKER,
  MAX_OVERFLOW_SHRINKS_PER_CHUNK,
  MIN_CHUNK_BUDGET_TOKENS,
  MIN_CHUNK_CONTENT_TOKENS,
  compactionFingerprint,
  planProgressiveChunk,
  providerGap,
  providerInputFloor,
  shrinkChunkBudget,
  splitOversizedText,
  type SerializedUnit,
} from "../../src/session/summary-budget"

const seed = 121084
const options = { seed, numRuns: 200 }
const id = (i: number) => MessageID.make("msg_" + i)
const sid = SessionID.make("ses_property")
const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test") }
const token = FastCheck.constantFrom("😀", "👨‍👩‍👧‍👦", "漢", "\ud800", "\udfff", "a", " ", "\n\n", "\n")
const unicode = FastCheck.tuple(
  FastCheck.array(token, { minLength: 1, maxLength: 12 }),
  FastCheck.integer({ min: 0, max: 20000 }),
).map(([xs, n]) =>
  xs
    .join("")
    .repeat(Math.ceil(n / xs.join("").length))
    .slice(0, n),
)

test("PBT: splitOversizedText is lossless and UTF-16 surrogate-pair safe", () => {
  FastCheck.assert(
    FastCheck.property(unicode, FastCheck.integer({ min: 1, max: 4096 }), (text, limit) => {
      const parts = splitOversizedText(text, limit)
      expect(parts.join("")).toBe(text)
      expect(parts.length).toBeLessThanOrEqual(Math.ceil(text.length / Math.max(2, limit)) * 2 + 1)
      for (const [i, p] of parts.entries()) {
        expect(p.length > 0 && p.length <= Math.max(2, limit)).toBe(true)
        expect(/[\uD800-\uDBFF]$/.test(p) && /^[\uDC00-\uDFFF]/.test(parts[i + 1] ?? "")).toBe(false)
      }
    }),
    {
      ...options,
      examples: [
        ["😀\n👨‍👩‍👧‍👦", 1],
        ["", 2],
      ],
    },
  )
})

function row(
  kind: "user" | "normal" | "length" | "api" | "aborted",
  i: number,
  len: number,
  tools: number,
  reasoning: number,
): SessionV1.WithParts {
  const base = { sessionID: sid, id: id(i), time: { created: i } }
  const part = { sessionID: sid, messageID: id(i), id: PartID.make("prt_" + i) }
  const text = "x".repeat(len)
  if (kind === "user")
    return { info: { ...base, role: "user", agent: "build", model }, parts: [{ ...part, type: "text", text }] }
  const failed =
    kind === "length"
      ? new SessionV1.OutputLengthError({}).toObject()
      : kind === "api"
        ? new SessionV1.APIError({ message: "bad", isRetryable: false }).toObject()
        : kind === "aborted"
          ? new SessionV1.AbortedError({ message: "stop" }).toObject()
          : undefined
  return {
    info: {
      ...base,
      ...model,
      role: "assistant",
      parentID: id(0),
      agent: "build",
      mode: "build",
      path: { cwd: "/", root: "/" },
      tokens: { input: 0, output: 0, cache: { read: 0, write: 0 }, reasoning: 0 },
      cost: 0,
      error: failed,
    },
    parts: [
      { ...part, type: "reasoning", text: `REASON_${i}!` + "r".repeat(reasoning), time: { start: 1, end: 2 } },
      ...(len ? [{ ...part, type: "text" as const, text }] : []),
      ...Array.from({ length: tools }, (_, j) => ({
        ...part,
        type: "tool" as const,
        tool: `tool_${i}_${j}!`,
        callID: `call_${i}_${j}`,
        state:
          j % 2 === 1
            ? {
                status: "error" as const,
                input: { index: j },
                error: `RESULT_${i}_${j}!`,
                time: { start: 1, end: 2 },
              }
            : {
                status: "completed" as const,
                input: { index: j },
                output: `RESULT_${i}_${j}!`,
                title: "ok",
                metadata: {},
                time: { start: 1, end: 2 },
              },
      })),
    ],
  }
}
test("PBT: serializeUnits omits failed reasoning, preserves tools, and collapses empty failures", async () => {
  const replayModel = ProviderTest.model()
  await FastCheck.assert(
    FastCheck.asyncProperty(
      FastCheck.array(
        FastCheck.tuple(
          FastCheck.constantFrom(
            "user" as const,
            "normal" as const,
            "length" as const,
            "api" as const,
            "aborted" as const,
          ),
          FastCheck.oneof(FastCheck.constant(0), FastCheck.integer({ min: 1, max: 10000 })),
          FastCheck.integer({ min: 0, max: 5 }),
          FastCheck.integer({ min: 0, max: 50000 }),
        ),
        { minLength: 1, maxLength: 40 },
      ),
      async (specs) => {
        const rows = specs.map(([kind, len, tools, r], i) => row(kind, i, len, tools, r))
        const before = JSON.stringify(rows)
        const units = serializeUnits(rows)
        const out = units.map((u) => u.text).join("\n")
        const replay = await Effect.runPromise(MessageV2.toModelMessagesEffect(rows, replayModel))
        const wire = JSON.stringify(replay)
        const results = replay.flatMap((m) => (m.role === "tool" ? m.content : []))
        let empty = 0
        const runs: number[] = []
        for (const [i, m] of rows.entries()) {
          const [kind, len, tools] = specs[i]!
          const hidden = kind === "length" || kind === "api" || (kind === "aborted" && !len && !tools)
          expect(MessageV2.assistantFailed(m)).toBe(hidden)
          expect(isHiddenFailedAssistant(m)).toBe(MessageV2.assistantFailed(m))
          if (hidden) expect(wire).not.toContain(`REASON_${i}!`)
          if (kind !== "user") expect(out.includes(`REASON_${i}!`)).toBe(!hidden)
          if (kind !== "user")
            for (let j = 0; j < tools; j++) {
              expect(out).toContain(`tool_${i}_${j}!`)
              expect(out).toContain(`RESULT_${i}_${j}!`)
              if (hidden) {
                expect(out).toContain(`[call ID: call_${i}_${j}]`)
                expect(results.find((r) => r.type === "tool-result" && r.toolCallId === `call_${i}_${j}`)).toMatchObject({
                  toolName: `tool_${i}_${j}!`,
                  output: { type: j % 2 === 0 ? "text" : "error-text", value: `RESULT_${i}_${j}!` },
                })
              }
            }
          if (hidden && len)
            expect(units.find((u) => u.index === i)?.text.match(/x+/)?.[0].length).toBe(
              Math.min(len, FAILED_ASSISTANT_TEXT_MAX_CHARS),
            )
          if (hidden && !len && !tools) {
            empty++
            continue
          }
          if (empty) runs.push(empty)
          empty = 0
        }
        if (empty) runs.push(empty)
        expect(Array.from(out.matchAll(/\[(\d+) failed assistant attempt/g), (m) => Number(m[1]))).toEqual(runs)
        expect(JSON.stringify(rows)).toBe(before)
      },
    ),
    options,
  )
})

function unit(text: string, index: number): SerializedUnit {
  return { text, index, messageID: id(index) }
}
test("a consumed partial unit resumes at the next unit, including an offset beyond its end", () => {
  const units = ["first", "second"].map(unit)
  for (const offset of [units[0]!.text.length, units[0]!.text.length + 1]) {
    const plan = Effect.runSync(
      planProgressiveChunk({
        units,
        cursor: { unitIndex: 0, charOffset: offset },
        effectiveBudget: MIN_CHUNK_BUDGET_TOKENS,
        prepareChunk: (_, context) => Effect.succeed({ stream: context, size: context.join("").length }),
      }),
    )
    expect(plan).toMatchObject({
      status: "ready",
      stream: ["second"],
      lastMessageID: units[1]!.messageID,
      nextCursor: { unitIndex: 2, charOffset: 0 },
      isFinal: true,
    })
  }
})

test("one unused UTF-16 code unit cannot produce an empty assistant label", () => {
  const failed = row("length", 1, FAILED_ASSISTANT_TEXT_MAX_CHARS - 1, 0, 0)
  failed.parts.push({ type: "text", text: "😀", id: PartID.ascending(), messageID: failed.info.id, sessionID: sid })
  const text = serializeUnits([failed])[0]!.text
  expect(text.split("\n").filter((line) => line.startsWith("[Assistant]: "))).toEqual([
    "[Assistant]: " + "x".repeat(FAILED_ASSISTANT_TEXT_MAX_CHARS - 1),
  ])
  expect(text).toContain("...[truncated]")
})

test("PBT: planProgressiveChunk strictly advances within budget and covers all units", () => {
  FastCheck.assert(
    FastCheck.property(
      FastCheck.array(FastCheck.integer({ min: 1, max: 15000 }), { minLength: 1, maxLength: 30 }),
      FastCheck.integer({ min: 0, max: 500 }),
      FastCheck.integer({ min: MIN_CHUNK_BUDGET_TOKENS, max: 4000 }),
      (sizes, overhead, effectiveBudget) => {
        const units = sizes.map((n, i) => unit(("😀" + i).repeat(Math.ceil(n / 2)).slice(0, n), i))
        let cursor = { unitIndex: 0, charOffset: 0 }
        const fed: string[] = []
        while (cursor.unitIndex < units.length) {
          const plan = Effect.runSync(
            planProgressiveChunk({
              units,
              cursor,
              effectiveBudget,
              prepareChunk: (_, context) =>
                Effect.succeed({
                  stream: context,
                  size: overhead + context.reduce((n, s) => n + Math.ceil(s.length / 3) + 8, 0),
                }),
            }),
          )
          if (plan.status === "budget-unshrinkable") {
            expect(effectiveBudget - overhead).toBeLessThan(MIN_CHUNK_CONTENT_TOKENS)
            return
          }
          expect(plan.size).toBeLessThanOrEqual(effectiveBudget)
          expect(
            plan.nextCursor.unitIndex > cursor.unitIndex ||
              (plan.nextCursor.unitIndex === cursor.unitIndex && plan.nextCursor.charOffset > cursor.charOffset),
          ).toBe(true)
          fed.push(...plan.stream.map((s) => s.replace(/^\[Continuation of [^\n]+\]\n/, "")))
          cursor = plan.nextCursor
        }
        expect(fed.join("")).toBe(units.map((u) => u.text).join(""))
      },
    ),
    options,
  )
})

test("PBT: adaptive overflow shrink always terminates and recovers whenever feasible", () => {
  FastCheck.assert(
    FastCheck.property(
      FastCheck.integer({ min: 0, max: 5000 }),
      FastCheck.integer({ min: MIN_CHUNK_BUDGET_TOKENS, max: 20000 }),
      FastCheck.integer({ min: 1, max: 50000 }),
      FastCheck.integer({ min: 1, max: MIN_CHUNK_CONTENT_TOKENS }),
      (trueLimit, initBudget, total, overhead) => {
        // Even at the smallest budget one whole unit fits with this framing.
        // This keeps the generated feasible workloads within the separate 256-chunk limit.
        const width = 2 * MIN_CHUNK_CONTENT_TOKENS
        const units = Array.from({ length: Math.ceil(total / width) }, (_, i) =>
          unit("z".repeat(Math.min(width, total - i * width)), i),
        )
        let budget = initBudget,
          shrinks = 0,
          calls = 0,
          chunks = 0
        let cursor = { unitIndex: 0, charOffset: 0 }
        while (chunks < MAX_TOTAL_CHUNKS_PER_MARKER) {
          const p = Effect.runSync(
            planProgressiveChunk({
              units,
              cursor,
              effectiveBudget: budget,
              prepareChunk: (_, context) =>
                Effect.succeed({
                  stream: context,
                  size: overhead + Math.ceil(context.join("").length / 3),
                }),
            }),
          )
          expect(p.status).toBe("ready")
          if (p.status !== "ready") throw new Error("unexpected overhead")
          calls++
          // The provider charges its fixed framing plus at least one minimum-size content block.
          const wireSize = overhead + Math.max(MIN_CHUNK_BUDGET_TOKENS, Math.ceil(p.stream.join("").length / 3))
          if (wireSize > trueLimit) {
            const next = shrinkChunkBudget(Math.min(budget, p.size), shrinks)
            if (next === undefined) break
            expect(next).toBeLessThan(budget)
            budget = next
            shrinks++
            continue
          }
          chunks++
          cursor = p.nextCursor
          if (p.isFinal) break
          shrinks = 0
        }
        expect(calls).toBeLessThanOrEqual(MAX_TOTAL_CHUNKS_PER_MARKER * (MAX_OVERFLOW_SHRINKS_PER_CHUNK + 1))
        expect(cursor.unitIndex === units.length).toBe(trueLimit >= MIN_CHUNK_BUDGET_TOKENS + overhead)
      },
    ),
    {
      ...options,
      examples: [
        [0, 16000, 50000, 12],
        [MIN_CHUNK_BUDGET_TOKENS + 64, 20000, 50000, 64],
        [MIN_CHUNK_BUDGET_TOKENS + 63, 20000, 50000, 64],
      ],
    },
  )
})

test("PBT: compactionFingerprint is deterministic and sensitive to model/budget/config changes", () => {
  FastCheck.assert(
    FastCheck.property(FastCheck.string(), FastCheck.nat(100000), FastCheck.nat(10), (name, n, k) => {
      const input = {
        markerID: name,
        summaryModel: [name, "sum"] as const,
        summaryBudget: n,
        primaryModel: [name, "work"] as const,
        usablePrimary: n,
        tailTurns: k,
        preserveRecentTokens: n,
        reserved: k,
        checkpoint: { head_end_message_id: name, last_message_id: name, last_char_offset: k },
      }
      const original = compactionFingerprint(input)
      expect(compactionFingerprint(structuredClone(input))).toBe(original)
      const late = { ...input, lateUserID: name + "late" }
      expect(compactionFingerprint(late)).toBe(original)
      for (const patch of [
        { markerID: name + "!" },
        { summaryModel: [name + "!", "sum"] as const },
        { summaryModel: [name, "sum!"] as const },
        { primaryModel: [name + "!", "work"] as const },
        { primaryModel: [name, "work!"] as const },
        { summaryBudget: n + 1 },
        { usablePrimary: n + 1 },
        { tailTurns: k + 1 },
        { preserveRecentTokens: n + 1 },
        { reserved: k + 1 },
        { checkpoint: undefined },
        ...Object.entries(input.checkpoint).map(([key, val]) => ({
          checkpoint: { ...input.checkpoint, [key]: typeof val === "string" ? val + "!" : val + 1 },
        })),
      ])
        expect(compactionFingerprint({ ...input, ...patch })).not.toBe(original)
    }),
    options,
  )
})

test("PBT: isContextOverflow and providerInputFloor distinguish overflow from minimum-input errors", () => {
  FastCheck.assert(
    FastCheck.property(FastCheck.integer({ min: 1, max: 10000000 }), FastCheck.boolean(), (n, commas) => {
      const floor = "at least " + (commas ? n.toLocaleString("en-US") : String(n)) + " input tokens"
      for (const msg of ["input too large: " + floor, floor + " exceeds the limit"]) {
        expect(isContextOverflow(msg)).toBe(true)
        expect(providerInputFloor(msg)).toBe(n)
        expect(isContextOverflow("rate limit: " + msg)).toBe(false)
      }
      expect(isContextOverflow("must provide " + floor)).toBe(false)
      expect(providerGap(floor)).toBeUndefined()
    }),
    options,
  )
})

test("checkpoint schema is optional and its exhausted reason matches the shared enumeration", () => {
  const old = { id: PartID.ascending(), messageID: id(0), sessionID: sid, type: "compaction" as const, auto: false }
  const decode = Schema.decodeUnknownSync(SessionV1.CompactionPart)
  expect(decode(old)).toEqual(old)
  for (const reason of COMPACTION_EXHAUSTED_REASONS) {
    const full = {
      ...old,
      checkpoint: {
        head_end_message_id: id(1),
        last_message_id: id(0),
        last_char_offset: 2,
        summary: "prior",
        effective_budget: 1000,
        chunks_completed: 1,
        updated: 10,
      },
      exhausted: { fingerprint: "f", attempts: 1, updated: 1, message: "use a larger window", reason },
    }
    expect(decode(full)).toEqual(full)
  }
  expect(() => Schema.decodeUnknownSync(CompactionExhaustedReason)("invalid")).toThrow()
})

test("failed reasoning projection and large Unicode splitting stay within the performance budget", () => {
  const rows = Array.from({ length: 100 }, (_, i) => row("length", i, 0, 0, 100_000))
  const start = performance.now()
  expect(serializeUnits(rows)).toHaveLength(1)
  const serializeMs = performance.now() - start
  const text = "😀a\n".repeat(262144)
  const split = performance.now()
  expect(splitOversizedText(text, 4096).join("")).toBe(text)
  const splitMs = performance.now() - split
  console.log("comprec-2 performance (ms)", { serializeMs, splitMs, seed, numRuns: options.numRuns })
  expect(serializeMs).toBeLessThan(500)
  expect(splitMs).toBeLessThan(200)
})
