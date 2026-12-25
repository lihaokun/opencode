import { expect, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { unwrap } from "solid-js/store"
import { createDelivery } from "../../src/prompt/delivery"
import { createFetch, json } from "../fixture/tui-sdk"

const sessionID = "ses_delivery"

test("a command with a lost reply is reconciled by exact ID, never executed twice", async () => {
  const calls: string[] = []
  const client = createOpencodeClient({
    baseUrl: "http://test",
    fetch: createFetch((url) => {
      calls.push(url.pathname)
      if (url.pathname.endsWith("/shell")) throw new Error("connection lost after acceptance")
      return json({ info: { sessionID, id: url.pathname.split("/").at(-1), role: "user" } })
    }).fetch,
  })
  const lifetime = new AbortController()
  const refreshed = Promise.withResolvers<void>()
  const delivery = createDelivery(client, lifetime.signal, refreshed.resolve)
  const draft = { input: "pwd", parts: [], mode: "shell" as const }
  const send = (messageID: string) =>
    client.session.shell({ sessionID, messageID, command: draft.input }, { throwOnError: true })
  try {
    expect(delivery.send(sessionID, "shell", draft, send)).toBe(true)
    const id = delivery.pending[sessionID]!.id
    expect(id).toStartWith("msg_")
    expect(delivery.send(sessionID, "shell", draft, send)).toBe(false)
    await refreshed.promise
    expect(delivery.pending[sessionID]).toBeUndefined()
    expect(calls).toEqual([`/session/${sessionID}/shell`, `/session/${sessionID}/message/${id}`])
  } finally {
    lifetime.abort()
  }
})

test.each([{ id: "msg_other" }, { sessionID: "ses_other" }, { role: "assistant" }])(
  "a successful lookup with a mismatched identity (%j) cannot confirm delivery",
  async (mismatch) => {
    const reads: string[] = []
    const client = createOpencodeClient({
      baseUrl: "http://test",
      fetch: createFetch((url) => {
        reads.push(url.pathname)
        return json({ info: { sessionID, id: url.pathname.split("/").at(-1), role: "user", ...mismatch } })
      }).fetch,
    })
    const lifetime = new AbortController()
    let refreshes = 0
    const delivery = createDelivery(client, lifetime.signal, () => refreshes++)
    const draft = { input: "keep me", parts: [] }
    try {
      delivery.send(sessionID, "prompt", draft, async () => undefined)
      const id = delivery.pending[sessionID]!.id
      await delivery.check(sessionID, id)
      expect(reads).toEqual([`/session/${sessionID}/message/${id}`])
      expect(unwrap(delivery.pending[sessionID])).toMatchObject({ id, draft, state: "unknown" })
      expect(refreshes).toBe(0)
    } finally {
      lifetime.abort()
    }
  },
)

test("unconfirmed drafts retain their mode and parts, and late replies never remove a newer draft", async () => {
  const lifetime = new AbortController()
  const client = createOpencodeClient({
    baseUrl: "http://test",
    fetch: createFetch(() => json({}, { status: 404 })).fetch,
  })
  const delivery = createDelivery(client, lifetime.signal, () => {})
  const draft = { input: "[paste]", mode: "normal" as const, parts: [{ type: "text" as const, text: "original" }] }
  const first = Promise.withResolvers<void>()
  try {
    delivery.send(sessionID, "command", draft, () => first.promise)
    const id = delivery.pending[sessionID]!.id
    draft.parts[0].text = "changed"
    await delivery.check(sessionID, id)
    expect(unwrap(delivery.pending[sessionID])).toMatchObject({
      state: "unknown",
      draft: { input: "[paste]", mode: "normal", parts: [{ type: "text", text: "original" }] },
    })
    delivery.remove(sessionID, id)
    delivery.send(sessionID, "prompt", draft, async () => new Response(null, { status: 204 }))
    first.resolve()
    await first.promise
    expect(delivery.pending[sessionID]?.state).toBe("sending")
    expect(delivery.pending[sessionID]?.id).not.toBe(id)
  } finally {
    lifetime.abort()
  }
})
