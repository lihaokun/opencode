import { expect, spyOn, test } from "bun:test"
import { scheduler } from "node:timers/promises"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect } from "effect"
import { unwrap } from "solid-js/store"
import { useEpilogue } from "../../../../src/context/epilogue"
import { usePromptRef } from "../../../../src/context/prompt"
import { useRoute } from "../../../../src/context/route"
import { useSDK } from "../../../../src/context/sdk"
import { useSync } from "../../../../src/context/sync"
import type { PromptInfo } from "../../../../src/prompt/history"
import { useToast } from "../../../../src/ui/toast"
import { tmpdir } from "../../../fixture/fixture"
import { createTuiResolvedConfig } from "../../../fixture/tui-runtime"
import { createFetch, directory, json, type FetchHandler } from "../../../fixture/tui-sdk"
import { wait } from "./sync-fixture"

const sessionID = "ses_remote"
const session = {
  id: sessionID,
  directory,
  projectID: "proj_test",
  title: "Remote test",
  slug: "remote",
  version: "test",
  time: { created: 0, updated: 0 },
}
const provider = {
  id: "test",
  name: "Test",
  models: { model: { id: "model", name: "Model", limit: { context: 10000 } } },
}

function contexts() {
  return { prompt: usePromptRef(), route: useRoute(), sdk: useSDK(), sync: useSync(), toast: useToast() }
}

// Run the real App, including the keyboard bindings and session route. Supplying
// an EventSource here would bypass both the SSE reader and the remote gates.
async function remote(options: { home?: boolean; connecting?: boolean; fetch?: FetchHandler } = {}) {
  await using cleanup = new AsyncDisposableStack()
  const tmp = cleanup.use(await tmpdir())
  await Bun.write(`${tmp.path}/kv.json`, "{}")
  const app = await createTestRenderer({ width: 110, height: 32, useThread: false, kittyKeyboard: true })
  spyOn(app.renderer, "waitForThemeMode").mockResolvedValue("dark")
  const core = await import("@opentui/core")
  const renderer = spyOn(core, "createCliRenderer").mockResolvedValue(app.renderer)
  cleanup.defer(() => renderer.mockRestore())
  const writes: string[] = []
  let stream: ReadableStreamDefaultController<Uint8Array>
  let connections = 0
  const calls = createFetch((url, method) => {
    const path = url.pathname
    // The workspace handshake runs on each server.connected, before any user submission.
    if (Flag.OPENCODE_EXPERIMENTAL_WORKSPACES && method === "POST" && path === "/sync/start") return json(true)
    if (method !== "GET") writes.push(`${method} ${path}`)
    const response = options.fetch?.(url, method)
    if (response) return response
    if (path === "/global/event") {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller
          connections++
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    }
    if (path === "/config/providers") return json({ providers: [provider], default: { test: "model" } })
    if (path === "/provider") return json({ all: [provider], connected: ["test"], default: { test: "model" } })
    if (path === "/agent") return json([{ name: "build", mode: "primary" }])
    if (path === "/session") return json(options.home ? [] : [session])
    if (path === `/session/${sessionID}`) return json(session)
    if (path === `/session/${sessionID}/prompt_async`) return new Response(null, { status: 204 })
    if (["message", "todo", "diff"].some((item) => path === `/session/${sessionID}/${item}`)) return json([])
    return undefined
  })
  const ready = Promise.withResolvers<ReturnType<typeof contexts>>()
  const { run } = await import("../../../../src/app")
  const task = Effect.runPromise(
    run({
      url: "http://test",
      directory,
      args: options.home ? {} : { sessionID },
      config: createTuiResolvedConfig(),
      fetch: calls.fetch,
      pluginHost: {
        async start({ api, runtime }) {
          const slots = runtime.setupSlots(api)
          const epilogue = useEpilogue()
          cleanup.defer(() => slots.dispose())
          cleanup.defer(() => epilogue())
          ready.resolve(contexts())
        },
        async dispose() {},
      },
    }).pipe(Effect.provide(Global.layerWith({ state: tmp.path }))),
  )
  cleanup.defer(async () => {
    if (!app.renderer.isDestroyed) app.renderer.destroy()
    await task
  })
  const ctx = await ready.promise
  // Prompt normally stashes unsubmitted text across unmounts in this process.
  cleanup.defer(() => ctx.prompt.current?.reset())
  await wait(() => ctx.sync.status === "complete" && !!ctx.prompt.current?.focused && connections > 0)
  expect(ctx.sdk.remote).toBe(true)
  function emit(payload: GlobalEvent["payload"]) {
    const event = { directory, payload }
    stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  }
  async function connect() {
    emit({ id: `evt_${connections}`, type: "server.connected", properties: {} })
    await wait(() => ctx.sdk.connection() === "connected")
  }
  if (!options.connecting) {
    await connect()
    await wait(() => ctx.sync.recovery() === "idle")
  }
  const resources = cleanup.move()
  return {
    ...ctx,
    writes,
    emit,
    connect,
    input: app.mockInput,
    get editor() {
      const ref = ctx.prompt.current
      if (!ref) throw new Error("No mounted prompt")
      return ref
    },
    async disconnect() {
      stream.close()
      await wait(() => ctx.sdk.connection() === "reconnecting")
    },
    async reconnect() {
      const count = connections
      ctx.sdk.reconnect()
      await wait(() => connections > count)
      await connect()
    },
    async frame() {
      await app.renderOnce()
      return app.captureCharFrame()
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}

test("Enter while reconnecting keeps the draft without a write", async () => {
  await using app = await remote()
  app.editor.set({ input: "not sent", parts: [] })
  await app.disconnect()
  app.input.pressEnter()
  await wait(() => app.toast.currentToast !== null || app.writes.length > 0)
  expect(app.writes).toEqual([])
  expect(app.toast.currentToast?.message).toBe("Reconnecting. Your input has not been sent.")
  expect(app.editor.current.input).toBe("not sent")
})

test("Enter with an unconfirmed prompt keeps the next input and sends only the first POST", async () => {
  await using app = await remote()
  app.editor.set({ input: "first", parts: [] })
  app.input.pressEnter()
  await wait(() => app.writes.length === 1 && app.editor.current.input === "")
  expect(app.sync.delivery.pending[sessionID]?.state).toBe("sending")
  app.editor.set({ input: "second", parts: [] })
  app.input.pressEnter()
  await wait(() => app.toast.currentToast !== null || app.writes.length > 1)
  expect(app.writes).toEqual([`POST /session/${sessionID}/prompt_async`])
  expect(app.toast.currentToast?.message).toBe("Waiting for delivery confirmation")
  expect(app.editor.current.input).toBe("second")
})

test.each(["edit", "mode change", "disconnect"])(
  "session creation interrupted by %s carries the draft to the new prompt without sending",
  async (change) => {
    const created = Promise.withResolvers<Response>()
    await using app = await remote({
      home: true,
      fetch: (url, method) => (url.pathname === "/session" && method === "POST" ? created.promise : undefined),
    })
    const home = app.editor
    home.set({ input: "original", parts: [] })
    app.input.pressEnter()
    await wait(() => app.writes.includes("POST /session"))
    const draft: PromptInfo = {
      input: change === "edit" ? "original edited" : "original",
      mode: change === "mode change" ? "shell" : "normal",
      parts: [],
    }
    if (change === "edit") await app.input.typeText(" edited")
    if (change === "mode change") home.set(draft)
    if (change === "disconnect") await app.disconnect()
    created.resolve(json(session))
    await wait(() => app.route.data.type === "session" && !!app.prompt.current?.focused)
    expect(app.writes).toEqual(["POST /session"])
    expect(unwrap(app.route.data)).toMatchObject({ type: "session", sessionID, prompt: draft })
    expect(app.editor).not.toBe(home)
    expect(unwrap(app.editor.current)).toEqual(draft)
    if (change === "mode change") expect(await app.frame()).toContain("Shell")
  },
)

test("backfilling an earlier permission keeps the displayed target until its reply", async () => {
  const current = { id: "per_2", sessionID, permission: "current_tool", patterns: [], metadata: {}, always: [] }
  const older = { ...current, id: "per_1", permission: "earlier_tool" }
  const permissions: (typeof current)[] = []
  await using app = await remote({
    fetch(url) {
      if (url.pathname === "/permission") return json(permissions)
      if (url.pathname.endsWith("/reply")) return json(true)
      return undefined
    },
  })
  app.emit({ id: "evt_asked", type: "permission.asked", properties: current })
  await wait(() => app.sync.data.permission[sessionID]?.length === 1)
  expect(await app.frame()).toContain("Call tool current_tool")
  permissions.push(older, current)
  await app.reconnect()
  await wait(() => app.sync.data.permission[sessionID]?.length === 2)
  expect(app.sync.data.permission[sessionID][0].id).toBe(older.id)
  expect(await app.frame()).toContain("Call tool current_tool")
  expect(app.writes).toEqual([])
  app.input.pressEnter()
  await wait(() => app.writes.length > 0)
  expect(app.writes).toEqual([`POST /permission/${current.id}/reply`])
  app.emit({
    id: "evt_reply",
    type: "permission.replied",
    properties: { sessionID, requestID: current.id, reply: "once" },
  })
  await wait(() => app.sync.data.permission[sessionID]?.length === 1)
  expect(await app.frame()).toContain("Call tool earlier_tool")
  expect(app.writes).toHaveLength(1)
})

test("/recover confirms, checks the original ID again and restores a shell draft without replaying it", async () => {
  const reads: string[] = []
  await using app = await remote({
    fetch(url) {
      if (url.pathname.endsWith("/shell")) return json({}, { status: 503 })
      if (!url.pathname.includes("/message/")) return undefined
      reads.push(url.pathname)
      return json({}, { status: 404 })
    },
  })
  const draft = { input: "pwd", parts: [], mode: "shell" as const }
  app.editor.set(draft)
  app.input.pressEnter()
  await wait(() => app.sync.delivery.pending[sessionID]?.state === "unknown")
  const path = `/session/${sessionID}/message/${app.sync.delivery.pending[sessionID]!.id}`
  expect(app.editor.current.input).toBe("")
  expect(app.writes).toEqual([`POST /session/${sessionID}/shell`])
  await app.input.typeText("/recover")
  app.input.pressEnter()
  expect(await app.frame()).toContain("Restore unconfirmed input?")
  expect(reads).toEqual([path])
  app.input.pressEnter()
  await wait(() => !app.sync.delivery.pending[sessionID])
  expect(reads).toEqual([path, path])
  expect(unwrap(app.editor.current)).toEqual(draft)
  expect(await app.frame()).toContain("Shell")
  expect(app.writes).toEqual([`POST /session/${sessionID}/shell`])
})

test("the remote footer separates connection, recovery progress and delivery status", async () => {
  const permissions = Promise.withResolvers<Response>()
  const retry = Promise.withResolvers<void>()
  let attempts = 0
  await using app = await remote({
    connecting: true,
    fetch(url) {
      if (url.pathname === "/permission") {
        attempts++
        if (attempts === 1) return permissions.promise
        if (attempts <= 4) return json({}, { status: 503 })
      }
      if (url.pathname.includes("/message/")) return json({}, { status: 404 })
      return undefined
    },
  })
  expect(await app.frame()).toContain("Remote · connecting… · /reconnect")
  await app.connect()
  await wait(() => app.sync.recovery() === "syncing")
  expect(await app.frame()).toContain("Remote · connected · syncing…")
  // Hold the first backoff until the retrying frame has actually rendered.
  const delay = spyOn(scheduler, "wait").mockImplementation(() => retry.promise)
  try {
    permissions.resolve(json({}, { status: 503 }))
    await wait(() => app.sync.recovery() === "retrying")
    expect(await app.frame()).toContain("Remote · connected · permissions sync failed (HTTP 503) · retrying…")
    retry.resolve()
    await wait(() => app.sync.recovery() === "failed")
    expect(await app.frame()).toContain("Remote · connected · permissions sync failed (HTTP 503) · /reconnect")
  } finally {
    retry.resolve()
    delay.mockRestore()
  }
  await app.disconnect()
  expect(await app.frame()).toContain("Remote · reconnecting… · /reconnect")
  await app.reconnect()
  await wait(() => app.sync.recovery() === "idle")
  expect((await app.frame()).trimEnd().split("\n").at(-1)).toBe("Remote · connected")
  app.editor.set({ input: "pending", parts: [] })
  app.input.pressEnter()
  await wait(() => app.sync.delivery.pending[sessionID]?.state === "sending")
  expect(await app.frame()).toContain("Waiting for delivery confirmation…")
  await app.sync.delivery.check(sessionID, app.sync.delivery.pending[sessionID]!.id)
  const frame = await app.frame()
  expect(frame).toContain("Delivery unknown · check session first · /recover or /dismiss")
  expect(frame).toContain("Remote · connected")
})
