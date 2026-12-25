import { expect, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { createRecovery } from "../../../../src/context/recovery"

function history(body: ReadableStream<Uint8Array>) {
  return Object.assign(async () => new Response(body, { headers: { "content-type": "application/json" } }), {
    preconnect: fetch.preconnect,
  })
}

test("a slow history response keeps making progress beyond the idle timeout", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(
        new ReadableStream({
          async start(controller) {
            for (const part of ["[", '{"info":{"id":', '"msg_slow"},"parts":[]}', "]"]) {
              controller.enqueue(new TextEncoder().encode(part))
              await Bun.sleep(80)
            }
            controller.close()
          },
        }),
        { headers: { "content-type": "application/json" } },
      )
    },
  })
  const client = createOpencodeClient({ baseUrl: server.url.origin, directory: "/remote" })
  const recovery = createRecovery({ signal: new AbortController().signal, fetch, idleTimeout: 220 })
  try {
    const result = await recovery.read("history", (options) =>
      client.session.messages({ sessionID: "ses_test" }, options),
    )
    expect(result.data[0].info.id).toBe("msg_slow")
  } finally {
    await server.stop(true)
  }
})

test("a stalled history body times out without cancelling the entire round", async () => {
  const cancelled = Promise.withResolvers<void>()
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("["))
    },
    cancel: () => cancelled.resolve(),
  })
  const client = createOpencodeClient({ baseUrl: "http://test" })
  const recovery = createRecovery({
    signal: new AbortController().signal,
    fetch: history(body),
    idleTimeout: 100,
    retryDelays: [],
  })
  const result = recovery.read("history", (options) => client.session.messages({ sessionID: "ses_test" }, options))
  await expect(result).rejects.toThrow("history sync failed (idle timeout)")
  await cancelled.promise
  expect(recovery.signal.aborted).toBe(false)
})

test("a failed read exhausts its own retries and keeps the final error", async () => {
  const retried: string[] = []
  const recovery = createRecovery({
    signal: new AbortController().signal,
    fetch,
    retryDelays: [1, 1, 1],
    onRetry(reason) {
      if (reason) retried.push(reason)
    },
  })
  let reads = 0
  const result = recovery.read("status", async () => {
    reads++
    throw new Error("private", { cause: { status: reads === 4 ? 502 : 503 } })
  })
  await expect(result).rejects.toThrow("status sync failed (HTTP 502)")
  expect(reads).toBe(4)
  expect(retried).toEqual(Array(3).fill("status sync failed (HTTP 503)"))
})

test("an exhausted read keeps its failure visible while another read finishes", async () => {
  const reasons: (string | undefined)[] = []
  const recovery = createRecovery({
    signal: new AbortController().signal,
    fetch,
    retryDelays: [1],
    onRetry: (reason) => reasons.push(reason),
  })
  const first = Promise.withResolvers<string>()
  let attempts = 0
  const status = recovery.read("status", async () => (++attempts === 1 ? first.promise : "ok"))
  const history = recovery.read("history", async () => {
    throw new Error("unavailable", { cause: { status: 503 } })
  })
  const [result] = await Promise.allSettled([history])
  expect(result.status).toBe("rejected")
  const failure = "history sync failed (HTTP 503)"
  expect(reasons).toStrictEqual([failure])

  // A later, successful retry must not clear the earlier failure either.
  first.reject(new Error("offline"))
  expect(await status).toBe("ok")
  expect(reasons).toStrictEqual([failure, "status sync failed (request error)", failure])
})

test("late session cancellation from a replaced round cannot clear the new error", async () => {
  const reasons: (string | undefined)[] = []
  const options = { fetch, retryDelays: [1], onRetry: (reason?: string) => reasons.push(reason) }
  const previous = new AbortController()
  const session = new AbortController()
  const old = createRecovery({ ...options, signal: previous.signal })
  const offline = async () => {
    throw new Error("offline")
  }
  await Promise.allSettled([old.read("history", offline, session.signal)])
  previous.abort()
  const current = createRecovery({ ...options, signal: new AbortController().signal })
  await Promise.allSettled([current.read("permissions", offline)])
  session.abort()
  expect(reasons).toStrictEqual(["history sync failed (request error)", "permissions sync failed (request error)"])
})

test("a new connection cancels a pending retry before it can send another request", async () => {
  const parent = new AbortController()
  const waiting = Promise.withResolvers<void>()
  const recovery = createRecovery({ signal: parent.signal, fetch, onRetry: () => waiting.resolve() })
  let reads = 0
  const result = recovery.read("questions", async () => {
    reads++
    throw new Error("offline")
  })
  await waiting.promise
  parent.abort(new Error("reconnected"))
  await expect(result).rejects.toThrow("reconnected")
  expect(reads).toBe(1)
})

test("the time limit and a newer reconnect both cancel in-progress history reads", async () => {
  for (const stop of ["limit", "reconnect"]) {
    const parent = new AbortController()
    const started = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<void>()
    const body = new ReadableStream(
      {
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(" "))
          started.resolve()
          return Bun.sleep(20)
        },
        cancel: () => cancelled.resolve(),
      },
      { highWaterMark: 0 },
    )
    const client = createOpencodeClient({ baseUrl: "http://test" })
    const recovery = createRecovery({ signal: parent.signal, fetch: history(body), maxDuration: 150 })
    const result = recovery.read("history", (options) => client.session.messages({ sessionID: "ses_test" }, options))
    await started.promise
    if (stop === "reconnect") parent.abort(new Error("new connection"))
    await expect(result).rejects.toThrow(stop === "limit" ? "history sync failed (time limit)" : "new connection")
    await cancelled.promise
  }
})
