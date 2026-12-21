import { Effect } from "effect"
import { CompactionExhaustedReason } from "@opencode-ai/schema/session-v1"
import type { MessageID } from "./schema"
import { asSchema, type ModelMessage } from "ai"
import type { LLMRequestPrep } from "./llm/request"

const tokens = (chars: number) => Math.ceil(chars / 3)

// Message framing and provider-specific encodings remain approximate. Use the
// same projection on both sides of the usage delta.
export function estimateMessages(messages: readonly ModelMessage[]) {
  return messages.reduce((sum, message) => {
    if (typeof message.content === "string") return sum + tokens(message.content.length)
    return (
      sum +
      tokens(
        message.content.reduce((length, part) => {
          if (part.type === "text" || part.type === "reasoning") return length + part.text.length
          if (part.type === "tool-call")
            return length + part.toolName.length + (JSON.stringify(part.input)?.length ?? 0)
          if (part.type === "tool-result")
            return length + part.toolName.length + (JSON.stringify(part.output)?.length ?? 0)
          return length + (JSON.stringify(part)?.length ?? 0)
        }, 0),
      )
    )
  }, 0)
}

export async function estimatePayload(payload: LLMRequestPrep.PreparedPayload) {
  const schemas = await Promise.all(
    Object.entries(payload.tools).map(async ([name, tool]) =>
      tokens(
        name.length +
          (tool.description?.length ?? 0) +
          JSON.stringify(await asSchema(tool.inputSchema).jsonSchema).length,
      ),
    ),
  )
  return (
    payload.system.reduce((sum, text) => sum + tokens(text.length), estimateMessages(payload.messages)) +
    schemas.reduce((sum, item) => sum + item, 0)
  )
}

export function calibratedInput(current: number, baseline?: { actual: number; estimate: number }) {
  return Math.max(0, current + (baseline ? baseline.actual - baseline.estimate : 0))
}

export function providerGap(message: string) {
  const parse = (actualText: string | undefined, limitText: string | undefined) => {
    const actual = Number(actualText?.replaceAll(",", ""))
    const limit = Number(limitText?.replaceAll(",", ""))
    if (Number.isSafeInteger(actual) && Number.isSafeInteger(limit) && actual > limit && limit > 0)
      return actual - limit
  }
  const direct = /([\d,]+)\s*tokens?\s*>\s*([\d,]+)/i.exec(message)
  const fromDirect = direct ? parse(direct[1], direct[2]) : undefined
  if (fromDirect !== undefined) return fromDirect
  const total =
    /maximum context length (?:of|is)\s*([\d,]+)\s*tokens?[^\n]{0,200}?requested (?:a total of )?([\d,]+)\s*tokens?/i.exec(
      message,
    )
  if (total) return parse(total[2], total[1])
}

export function firstStage(gap: number, budget: number) {
  return Math.max(5, Math.min(25, 5 * Math.ceil((gap * 20) / budget)))
}

// A single original prefix defines every stage. The caller reports the measured
// reduction only after sending a prepared candidate; otherwise keep the stage.
export function* recoveryBoundaries(
  budget: number,
  gap: number,
  groups: readonly { start: number; reduction: number }[],
): Generator<{ start: number; target: number }, void, number | undefined> {
  let stage = firstStage(gap, budget)
  for (const [index, group] of groups.entries()) {
    if (stage > 25) return
    const target = Math.ceil((budget * stage) / 100)
    if (group.reduction < target && index !== groups.length - 1) continue
    const actual = yield { start: group.start, target }
    if (actual === undefined) continue
    while (stage <= 25 && actual >= Math.ceil((budget * stage) / 100)) stage += 5
  }
}

// Runtime consumers use the schema's literal tuple, keeping package dependencies one-way.
export const COMPACTION_EXHAUSTED_REASONS = CompactionExhaustedReason.literals
export const COMPACTION_RECOVERY_MODES = ["single-shot", "tail-shift", "progressive-chunked", "exhausted"] as const
export const COMPACTION_CANDIDATE_VERDICTS = [
  "selected",
  "below-target",
  "replay-over-cap",
  "no-shrink",
  "skipped-tail-disabled",
  "skipped-single-message",
] as const
export const FAILED_ASSISTANT_TEXT_MAX_CHARS = 2_000
export const PROGRESSIVE_CHUNK_SAFETY_RATIO = 0.85
export const UNKNOWN_BUDGET_INITIAL_CHUNK_TOKENS = 16_384
export const MIN_CHUNK_BUDGET_TOKENS = 256
export const MIN_CHUNK_CONTENT_TOKENS = 128
export const CHUNK_SHRINK_FACTOR = 0.5
export const MAX_OVERFLOW_SHRINKS_PER_CHUNK = 8
export const MAX_TOTAL_CHUNKS_PER_MARKER = 256

export function providerInputFloor(message: string) {
  const match = /\bat least\s+([\d,]+)\s+input\s+tokens?\b/i.exec(message)
  const n = Number(match?.[1]?.replaceAll(",", ""))
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export function compactionFingerprint(input: {
  markerID: string
  summaryModel: readonly [string, string]
  summaryBudget: number
  primaryModel: readonly [string, string]
  usablePrimary: number
  tailTurns?: number
  preserveRecentTokens?: number
  reserved?: number
  checkpoint?: { head_end_message_id: string; last_message_id: string; last_char_offset?: number }
}) {
  return JSON.stringify([
    input.markerID,
    ...input.summaryModel,
    input.summaryBudget,
    ...input.primaryModel,
    input.usablePrimary,
    input.tailTurns,
    input.preserveRecentTokens,
    input.reserved,
    input.checkpoint?.head_end_message_id,
    input.checkpoint?.last_message_id,
    input.checkpoint?.last_char_offset,
  ])
}

export function splitsPair(text: string, at: number) {
  const a = text.charCodeAt(at - 1)
  const b = text.charCodeAt(at)
  return a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff
}

export function truncateUtf16Safe(text: string, limit: number) {
  return text.slice(0, splitsPair(text, limit) ? limit - 1 : limit)
}

function sliceEnd(text: string, start: number, limit: number) {
  if (start + limit >= text.length) return text.length
  const end = start + limit - Number(splitsPair(text, start + limit))
  const from = Math.max(start, end - Math.floor(limit / 5))
  const window = text.slice(from, end)
  for (const separator of ["\n\n", "\n"]) {
    const at = window.lastIndexOf(separator)
    if (at >= 0) return from + at + separator.length
  }
  for (let i = end - 1; i >= from; i--) if (/\s/.test(text[i]!)) return i + 1
  return end
}

export function splitOversizedText(text: string, maxChars: number) {
  const limit = Math.max(2, Math.floor(maxChars) || 2)
  const parts: string[] = []
  for (let start = 0; start < text.length; ) {
    const end = sliceEnd(text, start, limit)
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

export type SerializedUnit = { messageID: MessageID; index: number; text: string }
export type ChunkCursor = { unitIndex: number; charOffset: number }

export function shrinkChunkBudget(budget: number, shrinks: number) {
  const next = Math.max(MIN_CHUNK_BUDGET_TOKENS, Math.floor(budget * CHUNK_SHRINK_FACTOR))
  if (next >= budget || shrinks >= MAX_OVERFLOW_SHRINKS_PER_CHUNK) return undefined
  return next
}

// Pack original units greedily, then verify the complete prepared request.
// A cut within one message is always relative to the original UTF-16 string.
export function planProgressiveChunk<S>(input: {
  units: readonly SerializedUnit[]
  cursor: ChunkCursor
  rollingSummary?: string
  effectiveBudget: number
  prepareChunk: (prior: string | undefined, context: readonly string[]) => Effect.Effect<{ stream: S; size: number }>
}) {
  return Effect.gen(function* () {
    const current = input.units[input.cursor.unitIndex]
    const consumed = current && input.cursor.charOffset > 0 && input.cursor.charOffset >= current.text.length
    const start = consumed ? input.cursor.unitIndex + 1 : input.cursor.unitIndex
    const offset = consumed ? 0 : input.cursor.charOffset
    const overhead = (yield* input.prepareChunk(input.rollingSummary, [])).size
    const room = input.effectiveBudget - overhead
    const blocked = { status: "budget-unshrinkable" as const, overheadSize: overhead }
    const unit = input.units[start]
    if (!unit || room < MIN_CHUNK_CONTENT_TOKENS) return blocked
    const ready = (payload: { stream: S; size: number }, index: number, charOffset = 0) => ({
      status: "ready" as const,
      ...payload,
      lastMessageID: input.units[index]!.messageID,
      nextCursor: { unitIndex: charOffset ? index : index + 1, charOffset },
      isFinal: !charOffset && index + 1 === input.units.length,
    })
    if (!offset) {
      let end = start + 1
      let chars = unit.text.length
      while (end < input.units.length && chars + input.units[end]!.text.length + 2 <= room * 3) {
        chars += input.units[end]!.text.length + 2
        end++
      }
      const pack = (until: number) =>
        input.prepareChunk(
          input.rollingSummary,
          input.units.slice(start, until).map((u) => u.text),
        )
      const candidate = yield* pack(end)
      if (candidate.size <= input.effectiveBudget) return ready(candidate, end - 1)
      let low = start + 1
      let high = end - 1
      let best: ReturnType<typeof ready> | undefined
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const trial = yield* pack(mid)
        if (trial.size > input.effectiveBudget) {
          high = mid - 1
          continue
        }
        best = ready(trial, mid - 1)
        low = mid + 1
      }
      if (best) return best
    }
    let limit = Math.max(2, Math.min(unit.text.length - offset, Math.floor(room * 2.7)))
    for (;;) {
      const end = sliceEnd(unit.text, offset, limit)
      const piece = `[Continuation of ${unit.messageID}, UTF-16 ${offset}..${end}]\n${unit.text.slice(offset, end)}`
      const trial = yield* input.prepareChunk(input.rollingSummary, [piece])
      if (trial.size <= input.effectiveBudget && end > offset)
        return ready(trial, start, end < unit.text.length ? end : 0)
      if (limit === 2) return blocked
      limit = Math.max(2, Math.floor(limit / 2))
    }
  })
}
