import { scheduler } from "node:timers/promises"

type Options = { signal: AbortSignal; throwOnError: true; fetch?: typeof fetch }
export type RecoveryItem =
  | "history"
  | "session"
  | "todos"
  | "diff"
  | "session list"
  | "status"
  | "permissions"
  | "questions"

// Only show the operation and a bounded reason in the footer. SDK error
// messages can contain request URLs, local paths or response bodies.
export class RecoveryError extends Error {}

export function createRecovery(input: {
  signal: AbortSignal
  fetch: typeof fetch
  idleTimeout?: number
  maxDuration?: number
  retryDelays?: readonly number[]
  onRetry?: (reason?: string) => void
}) {
  const limit = AbortSignal.timeout(input.maxDuration ?? 300_000)
  const signal = AbortSignal.any([input.signal, limit])
  const delays = input.retryDelays ?? [2000, 4000, 8000]
  // Two busy sessions can retry the same operation at the same time.
  const failures = new Map<symbol, string>()

  async function read<T>(item: RecoveryItem, request: (options: Options) => Promise<T>, cancel?: AbortSignal) {
    const key = Symbol(item)
    const lifetime = cancel ? AbortSignal.any([signal, cancel]) : signal
    function clear() {
      if (failures.delete(key) && !signal.aborted) input.onRetry?.(failures.values().next().value)
    }
    let exhausted = false
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          if (attempt) await scheduler.wait(delays[attempt - 1], { signal: lifetime })
          lifetime.throwIfAborted()
          return await once(item, request, lifetime)
        } catch (error) {
          if (limit.aborted) throw new RecoveryError(`${item} sync failed (time limit)`)
          lifetime.throwIfAborted()
          if (!(error instanceof RecoveryError)) throw error
          failures.set(key, error.message)
          if (attempt >= delays.length) {
            // The read has settled, but its session can still be deleted while
            // other snapshots are in flight. Only that session owns this key.
            cancel?.addEventListener("abort", clear, { once: true })
            exhausted = true
            throw error
          }
          input.onRetry?.(error.message)
        }
      }
    } finally {
      if (!exhausted) clear()
    }
  }

  async function once<T>(item: RecoveryItem, request: (options: Options) => Promise<T>, lifetime: AbortSignal) {
    const idle = new AbortController()
    const timer = setTimeout(() => idle.abort(), input.idleTimeout ?? 30_000)
    const active = AbortSignal.any([lifetime, idle.signal])
    try {
      const result = await request({
        signal: active,
        throwOnError: true,
        fetch: item === "history" ? progressFetch(input.fetch, active, () => timer.refresh()) : undefined,
      })
      active.throwIfAborted()
      return result
    } catch (error) {
      if (error instanceof RecoveryError) throw error
      const reason = idle.signal.aborted ? "idle timeout" : describe(error)
      throw new RecoveryError(`${item} sync failed (${reason})`, { cause: error })
    } finally {
      clearTimeout(timer)
    }
  }

  return { signal, read }
}

// The SDK consumes the body *after* fetch resolves. Observe that same stream
// without cloning the transcript or letting SSE heartbeats reset this timer.
function progressFetch(fetcher: typeof fetch, signal: AbortSignal, progress: () => void) {
  return Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const options = { ...init, signal, timeout: false }
      const response = await fetcher(input, options)
      if (!response.body || !response.ok) return response
      progress()
      const watch = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (chunk.byteLength) progress()
          controller.enqueue(chunk)
        },
      })
      return new Response(response.body.pipeThrough(watch, { signal }), response)
    },
    { preconnect: fetcher.preconnect },
  )
}

function describe(error: unknown) {
  if (error instanceof SyntaxError) return "invalid JSON"
  const cause = error instanceof Error ? error.cause : undefined
  if (cause && typeof cause === "object" && "status" in cause && typeof cause.status === "number") {
    return `HTTP ${cause.status}`
  }
  return "request error"
}
