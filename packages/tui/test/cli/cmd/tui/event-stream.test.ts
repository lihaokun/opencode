import { expect, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { subscribeRemote } from "../../../../src/context/event-stream"

test("attach recovers from a silent real SSE socket and a failed reconnect, then stops", async () => {
  let requests = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      if (new URL(request.url).pathname !== "/global/event") return new Response(null, { status: 404 })
      if (++requests === 2) return new Response(null, { status: 503 })
      const event = { payload: { type: "server.connected", id: `evt_${requests}`, properties: {} } }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
            // Keep the socket open without sending heartbeats, like a stalled tunnel.
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      )
    },
  })
  const received: string[] = []
  let gaps = 0
  const stop = subscribeRemote({
    client: createOpencodeClient({ baseUrl: server.url.origin, directory: "/remote" }),
    receive: (event) => received.push(event.payload.type),
    disconnected: () => gaps++,
    idleTimeout: 150,
    retryDelay: 10,
  })
  try {
    const deadline = Date.now() + 3000
    while (received.length < 2 && Date.now() < deadline) await Bun.sleep(10)
    expect(received).toEqual(["server.connected", "server.connected"])
    expect(gaps).toBe(2)
    stop()
    await Bun.sleep(200)
    expect(requests).toBe(3)
    expect(gaps).toBe(2)
  } finally {
    stop()
    await server.stop(true)
  }
})
