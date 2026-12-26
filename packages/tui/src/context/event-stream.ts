import type { GlobalEvent, OpencodeClient } from "@opencode-ai/sdk/v2"

// One owner for retry, silence detection and teardown. A healthy SSH listener
// does not imply that an existing /global/event response is still receiving data.
export function subscribeRemote(input: {
  client: OpencodeClient
  receive: (event: GlobalEvent) => void
  disconnected: () => void
  idleTimeout?: number
  retryDelay?: number
}) {
  let stopped = false
  let delay = input.retryDelay ?? 1000
  let retry: ReturnType<typeof setTimeout> | undefined
  let connection: AbortController

  async function connect() {
    connection = new AbortController()
    const { signal } = connection
    // OpenCode sends server.connected immediately and a heartbeat every 10s.
    const arm = () => setTimeout(() => connection.abort(), input.idleTimeout ?? 60_000)
    let idle = arm()
    try {
      const events = await input.client.global.event({ signal, sseMaxRetryAttempts: 0 })
      for await (const event of events.stream) {
        if (signal.aborted) break
        clearTimeout(idle)
        idle = arm()
        delay = input.retryDelay ?? 1000
        input.receive(event)
      }
    } catch (error) {
      if (!signal.aborted) console.error("tui event stream failed", error)
    } finally {
      clearTimeout(idle)
      connection.abort()
      if (!stopped) {
        input.disconnected()
        retry = setTimeout(connect, delay)
        delay = Math.min(delay * 2, 30_000)
      }
    }
  }

  void connect()
  return () => {
    stopped = true
    clearTimeout(retry)
    connection.abort()
  }
}
