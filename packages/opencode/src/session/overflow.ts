import type { Config } from "@/config/config"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import type { MessageV2 } from "./message-v2"

const COMPACTION_BUFFER = 20_000

// Preflight heuristic for the token budget a request may occupy before the
// session compacts. Nothing here reaches the wire: the reserve is a bounded
// local allowance for output, derived from the model's declared output limit
// when there is one (honouring an explicit runtime cap) and from the
// compaction buffer otherwise.
export function usable(input: { cfg: ConfigV1.Info; model: Provider.Model; outputTokenMax?: number }) {
  const context = input.model.limit.context
  if (context === 0) return 0

  const envelope = ProviderTransform.maxOutputTokens(input.model, input.outputTokenMax)
  const explicit = input.cfg.compaction?.reserved
  const reserve = explicit ?? Math.min(COMPACTION_BUFFER, envelope ?? COMPACTION_BUFFER)

  if (input.model.limit.input) return Math.max(0, input.model.limit.input - reserve)
  // Without a declared input limit the whole output envelope is held back —
  // unless that would consume the window: an unknown limit, or a limit that
  // spans the context (the catalog's "no separate output cap" shape, e.g.
  // output === context), falls back to the derived reserve capped at half the
  // window so usable never collapses to zero and blocks the first turn. An
  // explicit `reserved` is the user's number and is used as is.
  if (envelope !== undefined && envelope < context) return context - envelope
  if (explicit !== undefined) return Math.max(0, context - explicit)
  return Math.max(0, context - Math.min(reserve, Math.floor(context / 2)))
}

export function isOverflow(input: {
  cfg: ConfigV1.Info
  tokens: SessionV1.Assistant["tokens"]
  model: Provider.Model
  outputTokenMax?: number
}) {
  if (input.cfg.compaction?.auto === false) return false
  if (input.model.limit.context === 0) return false

  const count =
    input.tokens.total || input.tokens.input + input.tokens.output + input.tokens.cache.read + input.tokens.cache.write
  return count >= usable(input)
}
