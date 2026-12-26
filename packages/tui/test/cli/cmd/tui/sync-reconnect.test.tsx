/** @jsxImportSource @opentui/solid */
import { expect, spyOn, test } from "bun:test"
import { scheduler } from "node:timers/promises"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { tmpdir } from "../../../fixture/fixture"
import { json, mount, wait } from "./sync-fixture"

const sessionID = "ses_reconnect"
const messageID = "msg_reconnect"
const partID = "prt_reconnect"
const session = {
  id: sessionID,
  title: "reconnect",
  time: { created: 0, updated: 0 },
  version: "1.15.13",
  directory: "/tmp/opencode/packages/opencode",
}
const assistant = {
  id: messageID,
  sessionID,
  role: "assistant" as const,
  agent: "build",
  modelID: "model",
  providerID: "test",
  mode: "build",
  parentID: "msg_user",
  path: { cwd: session.directory, root: session.directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, completed: undefined as number | undefined },
}

function connected(id: string): GlobalEvent {
  return { directory: "/tmp/other", project: "proj_test", payload: { id, type: "server.connected", properties: {} } }
}

function deleted(): GlobalEvent {
  const info = { ...session, slug: "reconnect", projectID: "proj_test" }
  return {
    directory: info.directory,
    payload: { id: "evt_delete", type: "session.deleted", properties: { sessionID, info } },
  }
}

test("a reply that finished while the event stream was down stops spinning once the stream reconnects", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")

  let completed: number | undefined
  let text = ""
  const { app, emit, sync } = await mount((url) => {
    if (url.pathname === "/session") return json([session])
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname === `/session/${sessionID}/message`) {
      return json([
        {
          info: { ...assistant, time: { created: 1, completed } },
          parts: [{ id: partID, sessionID, messageID, type: "text", text }],
        },
      ])
    }
    if (url.pathname === `/session/${sessionID}/todo` || url.pathname === `/session/${sessionID}/diff`) return json([])
    return undefined
  }, tmp.path)

  try {
    // The first `server.connected` follows a fresh bootstrap and is not a reconnect.
    emit(connected("evt_initial"))
    await sync.session.sync(sessionID)
    expect(sync.session.status(sessionID)).toBe("working")

    // The reply finishes on the server while the stream is down, so its
    // completion event never reaches the client.
    completed = 2
    text = "done"
    emit(connected("evt_reconnect"))

    await wait(() => sync.session.status(sessionID) === "idle")
    expect(sync.data.message[sessionID][0].time).toMatchObject({ completed: 2 })
    expect(sync.data.part[messageID][0]).toMatchObject({ text: "done" })
  } finally {
    app.renderer.destroy()
  }
})

test("a session that became busy on the server during the gap is reloaded", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")

  let busy = false
  let reloads = 0
  const { app, emit, sync } = await mount((url) => {
    if (url.pathname === "/session") return json([session])
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname === `/session/${sessionID}/message`) {
      reloads++
      return json([{ info: { ...assistant, time: { created: 1, completed: 2 } }, parts: [] }])
    }
    if (url.pathname === `/session/${sessionID}/todo` || url.pathname === `/session/${sessionID}/diff`) return json([])
    if (url.pathname === "/session/status") return json(busy ? { [sessionID]: { type: "busy" } } : {})
    return undefined
  }, tmp.path)

  try {
    emit(connected("evt_initial"))
    await sync.session.sync(sessionID)
    expect(sync.session.status(sessionID)).toBe("idle")

    busy = true
    emit(connected("evt_reconnect"))
    await wait(() => reloads === 2)
  } finally {
    app.renderer.destroy()
  }
})

test("inactive idle sessions are refreshed on their next visit", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")

  let statusCalls = 0
  let reloads = 0
  const { app, emit, sync } = await mount((url) => {
    if (url.pathname === "/session") return json([session])
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname === `/session/${sessionID}/message`) {
      reloads++
      return json([{ info: { ...assistant, time: { created: 1, completed: 2 } }, parts: [] }])
    }
    if (url.pathname === `/session/${sessionID}/todo` || url.pathname === `/session/${sessionID}/diff`) return json([])
    if (url.pathname === "/session/status") {
      statusCalls++
      return json({})
    }
    return undefined
  }, tmp.path)

  try {
    emit(connected("evt_initial"))
    await sync.session.sync(sessionID)
    expect(sync.session.status(sessionID)).toBe("idle")

    emit(connected("evt_reconnect"))
    await wait(() => statusCalls >= 2 && sync.recovery() === "idle")

    expect(reloads).toBe(1)
    await sync.session.sync(sessionID)
    expect(reloads).toBe(2)
  } finally {
    app.renderer.destroy()
  }
})

test("reload even an idle visible session; a failed snapshot cannot blank the screen", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  let reads = 0
  const { app, emit, route, sync } = await mount((url) => {
    if (url.pathname === "/session") return json([session])
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname === `/session/${sessionID}/message`) {
      if (++reads === 2) return json({}, { status: 503 })
      return json([
        {
          info: { ...assistant, time: { created: 1, completed: 2 } },
          parts: [{ id: partID, type: "text", text: `snapshot ${reads}` }],
        },
      ])
    }
    if (url.pathname === "/permission") return json([{ sessionID, id: "per_gap" }])
    if (url.pathname === "/question") return json([{ sessionID, id: "que_gap" }])
    if (url.pathname.endsWith("/todo") || url.pathname.endsWith("/diff")) return json([])
    return undefined
  }, tmp.path)
  try {
    route.navigate({ type: "session", sessionID })
    emit(connected("evt_initial"))
    await sync.session.sync(sessionID)
    emit(connected("evt_gap"))
    await wait(() => sync.recovery() === "retrying")
    expect(sync.recoveryError()).toBe("history sync failed (HTTP 503)")
    expect(sync.data.part[messageID][0]).toMatchObject({ text: "snapshot 1" })
    emit(connected("evt_restored"))
    await wait(() => reads === 3 && sync.recovery() === "idle")
    expect(sync.recoveryError()).toBeUndefined()
    expect(sync.data.part[messageID][0]).toMatchObject({ text: "snapshot 3" })
    expect(sync.data.permission[sessionID][0].id).toBe("per_gap")
    expect(sync.data.question[sessionID][0].id).toBe("que_gap")
  } finally {
    app.renderer.destroy()
  }
})

test.each(["pending", "finished"])("session deletion clears a history failure with todo %s", async (todo) => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const todos = Promise.withResolvers<Response>()
  const permissions = Promise.withResolvers<Response>()
  let reads = 0
  const { app, emit, route, sync } = await mount((url) => {
    if (url.pathname === "/session") return json([session])
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname.endsWith("/message")) {
      reads++
      return json({}, { status: 503 })
    }
    if (url.pathname.endsWith("/todo")) return todo === "pending" ? todos.promise : json([])
    if (url.pathname.endsWith("/diff")) return json([])
    if (url.pathname === "/permission") return permissions.promise
    return undefined
  }, tmp.path)
  const delay = spyOn(scheduler, "wait").mockResolvedValue(undefined)
  try {
    route.navigate({ type: "session", sessionID })
    emit(connected("evt_initial"))
    emit(connected("evt_reconnect"))
    await wait(() => reads === 4)
    expect(sync.recoveryError()).toBe("history sync failed (HTTP 503)")
    emit(deleted())
    await wait(() => !sync.session.get(sessionID))
    expect(sync.recoveryError()).toBeUndefined()
    expect(sync.recovery()).toBe("syncing")
    todos.resolve(json([]))
    permissions.resolve(json([]))
    await wait(() => sync.recovery() !== "syncing")
    expect(sync.recovery()).toBe("idle")
    expect(sync.recoveryError()).toBeUndefined()
  } finally {
    delay.mockRestore()
    app.renderer.destroy()
  }
})

test("deleting the visible session keeps another session's exhausted history error", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const other = { ...session, id: "ses_busy" }
  const permissions = Promise.withResolvers<Response>()
  const history = Promise.withResolvers<Response>()
  let visibleReads = 0
  let busyReads = 0
  const { app, emit, route, sync } = await mount((url) => {
    if (url.pathname === "/session") return json([session, other])
    if (url.pathname === "/session/status") return json({ [other.id]: { type: "busy" } })
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname === `/session/${other.id}`) return json(other)
    if (url.pathname === `/session/${sessionID}/message`) {
      visibleReads++
      return visibleReads === 1 ? history.promise : json({}, { status: 503 })
    }
    if (url.pathname === `/session/${other.id}/message`) {
      busyReads++
      return busyReads === 1 ? json([]) : json({}, { status: 502 })
    }
    if (url.pathname.endsWith("/todo") || url.pathname.endsWith("/diff")) return json([])
    if (url.pathname === "/permission") return permissions.promise
    return undefined
  }, tmp.path)
  const delay = spyOn(scheduler, "wait").mockResolvedValue(undefined)
  try {
    emit(connected("evt_initial"))
    await sync.session.sync(other.id)
    route.navigate({ type: "session", sessionID })
    emit(connected("evt_reconnect"))
    await wait(() => busyReads === 5) // Initial load plus four recovery attempts.
    const failure = "history sync failed (HTTP 502)"
    expect(sync.recoveryError()).toBe(failure)
    history.resolve(json({}, { status: 503 }))
    await wait(() => visibleReads === 4)
    route.navigate({ type: "session", sessionID: other.id })
    expect(sync.recoveryError()).toBe("history sync failed (HTTP 503)")
    emit(deleted())
    await wait(() => !sync.session.get(sessionID))
    expect(sync.recovery()).toBe("retrying")
    expect(sync.recoveryError()).toBe(failure)
    permissions.resolve(json([]))
    await wait(() => sync.recovery() === "failed")
    expect(sync.recoveryError()).toBe(failure)
  } finally {
    delay.mockRestore()
    app.renderer.destroy()
  }
})

test("a permission refresh failure identifies the operation without exposing the response body", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const { app, emit, sync } = await mount((url) => {
    if (url.pathname === "/permission") return json({ message: "private server details" }, { status: 403 })
    return undefined
  }, tmp.path)
  try {
    emit(connected("evt_initial"))
    emit(connected("evt_reconnect"))
    await wait(() => sync.recovery() === "retrying")
    expect(sync.recoveryError()).toBe("permissions sync failed (HTTP 403)")
  } finally {
    app.renderer.destroy()
  }
})

for (const failed of ["message", "diff"]) {
  test(`only the failed ${failed} read retries; the other seven snapshots are kept`, async () => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const root = `/session/${sessionID}`
    const paths = [
      root,
      `${root}/message`,
      `${root}/todo`,
      `${root}/diff`,
      "/session",
      "/session/status",
      "/permission",
      "/question",
    ]
    const calls: string[] = []
    const { app, emit, route, sync } = await mount((url) => {
      const path = url.pathname
      if (!paths.includes(path)) return undefined
      const first = !calls.includes(path)
      calls.push(path)
      if (path === `${root}/${failed}` && first) return json({}, { status: 503 })
      if (path === root) return json(session)
      if (path === "/session") return json([session])
      if (path === `${root}/message`) return json([{ info: assistant, parts: [] }])
      if (path === `${root}/diff`) return json([{ file: "snapshot.txt" }])
      if (path === `${root}/todo`) return json([])
      return undefined
    }, tmp.path)
    try {
      calls.length = 0 // Ignore initial bootstrap reads.
      route.navigate({ type: "session", sessionID })
      emit(connected("evt_initial"))
      emit(connected("evt_reconnect"))
      await wait(() => sync.recovery() === "retrying")
      if (failed === "message") {
        expect(sync.data.session_diff[sessionID]?.[0].file).toBe("snapshot.txt")
      } else {
        expect(sync.data.message[sessionID]?.[0].id).toBe(messageID)
        emit({
          directory: session.directory,
          payload: { id: "evt_diff", type: "session.diff", properties: { sessionID, diff: [] } },
        })
      }
      await wait(() => sync.recovery() === "idle", 5000)
      expect(sync.recoveryError()).toBeUndefined()
      expect(calls.toSorted()).toEqual([...paths, `${root}/${failed}`].toSorted())
      expect(sync.data.message[sessionID][0].id).toBe(messageID)
      if (failed === "diff") expect(sync.data.session_diff[sessionID]).toEqual([])
    } finally {
      app.renderer.destroy()
    }
  })
}

test("a permission retry can finish while the original history download is still in flight", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const history = Promise.withResolvers<Response>()
  let downloads = 0
  let permissions = 0
  const { app, emit, route, sync } = await mount((url) => {
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname.endsWith("/message")) {
      downloads++
      return history.promise
    }
    if (url.pathname.endsWith("/todo") || url.pathname.endsWith("/diff")) return json([])
    if (url.pathname === "/permission") {
      if (++permissions === 1) return json({}, { status: 503 })
      return json([{ id: "per_missed", sessionID }])
    }
    return undefined
  }, tmp.path)
  try {
    route.navigate({ type: "session", sessionID })
    emit(connected("evt_initial"))
    emit(connected("evt_reconnect"))
    await wait(() => sync.data.permission[sessionID]?.[0]?.id === "per_missed", 5000)
    expect(sync.recovery()).toBe("syncing")
    expect(sync.recoveryError()).toBeUndefined()
    history.resolve(json([{ info: assistant, parts: [] }]))
    await wait(() => sync.recovery() === "idle")
    expect(sync.data.message[sessionID][0].id).toBe(messageID)
    expect(downloads).toBe(1)
    expect(permissions).toBe(2)
  } finally {
    app.renderer.destroy()
  }
})

test("a live permission and a missed permission in the same session can be handled in sequence", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const snapshot = Promise.withResolvers<Response>()
  const { app, emit, sync } = await mount(
    (url) => (url.pathname === "/permission" ? snapshot.promise : undefined),
    tmp.path,
  )
  const first = { id: "per_1", sessionID, permission: "read", patterns: ["a.txt"], metadata: {}, always: [] }
  const second = { ...first, id: "per_2", patterns: ["b.txt"] }
  const reply = (requestID: string) =>
    emit({
      directory: session.directory,
      payload: {
        id: `evt_${requestID}`,
        type: "permission.replied",
        properties: { sessionID, requestID, reply: "once" },
      },
    })
  try {
    emit(connected("evt_initial"))
    emit(connected("evt_reconnect"))
    await wait(() => sync.recovery() === "syncing")
    reply("per_done")
    emit({ directory: session.directory, payload: { id: "evt_live", type: "permission.asked", properties: second } })
    await wait(() => sync.data.permission[sessionID]?.[0]?.id === second.id)

    snapshot.resolve(json([{ ...first, id: "per_done" }, first]))
    await wait(() => sync.recovery() === "idle")
    expect(sync.data.permission[sessionID].map((r) => r.id)).toEqual([first.id, second.id])
    reply(first.id)
    await wait(() => sync.data.permission[sessionID]?.[0]?.id === second.id)
    reply(second.id)
    await wait(() => sync.data.permission[sessionID]?.length === 0)
  } finally {
    app.renderer.destroy()
  }
})

test("live questions in another session do not hide missed questions or revive resolved ones", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const snapshot = Promise.withResolvers<Response>()
  const { app, emit, sync } = await mount(
    (url) => (url.pathname === "/question" ? snapshot.promise : undefined),
    tmp.path,
  )
  const missed = { sessionID, id: "que_gap", questions: [] }
  const live = { ...missed, sessionID: "ses_other", id: "que_live" }
  const send = (payload: GlobalEvent["payload"]) => emit({ directory: session.directory, payload })
  try {
    emit(connected("evt_initial"))
    emit(connected("evt_reconnect"))
    await wait(() => sync.recovery() === "syncing")
    send({ id: "evt_reply", type: "question.replied", properties: { sessionID, requestID: "que_done", answers: [] } })
    send({ id: "evt_reject", type: "question.rejected", properties: { sessionID, requestID: "que_skip" } })
    send({ id: "evt_live", type: "question.asked", properties: live })
    await wait(() => sync.data.question[live.sessionID]?.[0]?.id === live.id)

    snapshot.resolve(json([missed, { ...missed, id: "que_done" }, { ...missed, id: "que_skip" }, live]))
    await wait(() => sync.recovery() === "idle")
    expect(sync.data.question[sessionID]).toEqual([missed])
    expect(sync.data.question[live.sessionID]).toEqual([live])
  } finally {
    app.renderer.destroy()
  }
})

test("a scheduled prompt is confirmed by the matching persisted user message after reconnect", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  let id = ""
  const { app, emit, route, sync } = await mount((url) => {
    if (url.pathname === "/session") return json([session])
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname === `/session/${sessionID}/message`) {
      return json([{ info: { id, sessionID, role: "user", time: { created: 1 } }, parts: [] }])
    }
    if (url.pathname.endsWith("/todo") || url.pathname.endsWith("/diff")) return json([])
    return undefined
  }, tmp.path)
  try {
    route.navigate({ type: "session", sessionID })
    emit(connected("evt_initial"))
    sync.delivery.send(sessionID, "prompt", { input: "test", parts: [] }, async (messageID) => {
      id = messageID
      return new Response(null, { status: 204 })
    })
    await Bun.sleep(0)
    expect(sync.delivery.pending[sessionID]?.id).toBe(id)
    emit(connected("evt_recovered"))
    await wait(() => !sync.delivery.pending[sessionID])
    expect(sync.data.message[sessionID][0].id).toBe(id)
  } finally {
    app.renderer.destroy()
  }
})

test("an old in-flight load cannot replace a new connection's snapshot", async () => {
  await using tmp = await tmpdir()
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const slow = Promise.withResolvers<Response>()
  let reads = 0
  const { app, emit, route, sync } = await mount((url) => {
    if (url.pathname === "/session") return json([session])
    if (url.pathname === `/session/${sessionID}`) return json(session)
    if (url.pathname === `/session/${sessionID}/message`) {
      if (++reads === 1) return slow.promise
      return json([{ info: assistant, parts: [] }])
    }
    if (url.pathname.endsWith("/todo") || url.pathname.endsWith("/diff")) return json([])
    return undefined
  }, tmp.path)
  try {
    route.navigate({ type: "session", sessionID })
    emit(connected("evt_initial"))
    const initial = sync.session.sync(sessionID)
    await wait(() => reads === 1)
    emit(connected("evt_recovered"))
    await wait(() => reads === 2 && sync.recovery() === "idle")
    slow.resolve(json([]))
    await initial
    expect(sync.data.message[sessionID][0].id).toBe(messageID)
  } finally {
    app.renderer.destroy()
  }
})
