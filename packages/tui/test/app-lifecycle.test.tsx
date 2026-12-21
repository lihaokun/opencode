import { expect, mock, spyOn, test } from "bun:test"
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"

test("SIGHUP clears title and disposes scoped resources once", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, useThread: false })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const titles: string[] = []
  const setTitle = setup.renderer.setTerminalTitle.bind(setup.renderer)
  setup.renderer.setTerminalTitle = (title) => {
    titles.push(title)
    setTitle(title)
  }
  const listeners = new Set(process.listeners("SIGHUP"))
  const events = createEventSource()
  const calls = createFetch()
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  let disposes = 0

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {
            started()
          },
          async dispose() {
            disposes++
          },
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )
    await ready
    process.emit("SIGHUP")
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(titles).toContain("fcode")
    expect(titles).not.toContain("OpenCode")
    expect(titles.at(-1)).toBe("")
    expect(disposes).toBe(1)
    expect(process.listeners("SIGHUP").every((listener) => listeners.has(listener))).toBe(true)
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

test("app.exit prints the session epilogue after scoped cleanup", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, useThread: false })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const demoSession = {
    id: "dummy",
    title: "Demo session",
    slug: "dummy",
    projectID: "project",
    directory,
    version: "0.0.0-test",
    time: { created: 0, updated: 0 },
  }
  // A configured provider keeps the app in base mode: with zero providers the
  // app force-opens the connect-provider dialog once sync completes, which
  // pushes the "modal" mode and the base-mode app_exit binding stops
  // matching — the keystroke guard could never fire.
  const provider = {
    id: "test",
    name: "Test",
    models: { "test-model": { id: "test-model", name: "Test Model", limit: { context: 200000 } } },
  }
  const calls = createFetch((url) => {
    if (url.pathname === "/session") return json([demoSession])
    // The app now lives past the first app.exit press, so the session route's
    // own session.get fires; without this it errors and navigates home.
    if (url.pathname === "/session/dummy") return json(demoSession)
    if (url.pathname === "/part") return json([])
    if (url.pathname === "/config/providers") return json({ providers: [provider], default: { test: "test-model" } })
    if (url.pathname === "/provider")
      return json({ all: [provider], default: { test: "test-model" }, connected: ["test"] })
  })
  const title = spyOn(setup.renderer, "setTerminalTitle")
  const originalWrite = process.stdout.write.bind(process.stdout)
  let stdout = ""
  let api: TuiPluginApi | undefined
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  }) as typeof process.stdout.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: { continue: true },
        pluginHost: {
          async start(input) {
            api = input.api
            started()
          },
          async dispose() {},
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await ready
    await setup.renderOnce()
    await setup.renderOnce()
    // app.exit as a command (the /exit slash entry) is an explicit intent —
    // a single dispatch exits without the two-press guard.
    api?.keymap.dispatchCommand("app.exit")
    await task

    expect(stdout).toContain("Demo session")
    expect(stdout).toContain("fcode -s dummy")
    expect(title).toHaveBeenCalledWith("fcode | Demo session")
    expect(title.mock.calls.flat().join("\n")).not.toMatch(/OpenCode|OC \| /)
  } finally {
    process.stdout.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})

// Shared harness for the key-binding tests below: mounts the real app over a
// test renderer with a configured provider (zero providers would auto-open the
// connect-provider dialog, which pushes the keymap into "modal" mode and the
// base-mode app_exit binding never fires — see the devlog for PR #88).
async function mountApp(width = 80) {
  const setup = await createTestRenderer({ width, height: 24, useThread: false })
  const core = await import("@opentui/core")
  mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const demoSession = {
    id: "dummy",
    title: "Demo session",
    slug: "dummy",
    projectID: "project",
    directory,
    version: "0.0.0-test",
    time: { created: 0, updated: 0 },
  }
  const provider = {
    id: "test",
    name: "Test",
    models: { "test-model": { id: "test-model", name: "Test Model", limit: { context: 200000 } } },
  }
  const calls = createFetch((url) => {
    if (url.pathname === "/session") return json([demoSession])
    // The app lives past the first app.exit press, so the session route's own
    // session.get fires; without this it errors and navigates home.
    if (url.pathname === "/session/dummy") return json(demoSession)
    if (url.pathname === "/part") return json([])
    if (url.pathname === "/config/providers") return json({ providers: [provider], default: { test: "test-model" } })
    if (url.pathname === "/provider")
      return json({ all: [provider], default: { test: "test-model" }, connected: ["test"] })
  })
  const originalWrite = process.stdout.write.bind(process.stdout)
  let stdout = ""
  let api: TuiPluginApi | undefined
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })

  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  }) as typeof process.stdout.write

  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      url: "http://test",
      directory,
      config: createTuiResolvedConfig({ plugin_enabled: {} }),
      fetch: calls.fetch,
      events: events.source,
      args: { continue: true },
      pluginHost: {
        async start(input) {
          api = input.api
          started()
        },
        async dispose() {},
      },
    }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
  )
  await ready
  await setup.renderOnce()
  await setup.renderOnce()
  return {
    setup,
    api: () => api,
    task,
    stdout: () => stdout,
    async dispose() {
      process.stdout.write = originalWrite
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      mock.restore()
    },
  }
}

async function waitFocused(setup: Awaited<ReturnType<typeof createTestRenderer>>) {
  for (let i = 0; i < 50; i++) {
    if (setup.renderer.currentFocusedEditor) return
    await Bun.sleep(20)
    await setup.renderOnce()
  }
  throw new Error("palette filter input never focused")
}

test("a single ctrl+d key press only warns; the second inside the window exits", async () => {
  const app = await mountApp()
  const setup = app.setup
  try {
    // The two-press guard is on the key binding, so drive it with the real
    // keymap through the rendered app rather than dispatching the command.
    // The toast is the observable first-press effect; wait for it so the
    // second press lands inside the window against a settled keymap. Drive
    // ctrl+d (not ctrl+c) so the assertion proves the toast names the key
    // that was actually pressed — the same command is bound to both.
    setup.mockInput.pressKey("d", { ctrl: true })
    await setup.waitForFrame((frame) => frame.includes("Press ctrl+d again to exit"))
    expect(setup.renderer.isDestroyed).toBe(false)
    expect(setup.captureCharFrame()).not.toContain("Press ctrl+c again")

    setup.mockInput.pressKey("d", { ctrl: true })
    await app.task
  } finally {
    await app.dispose()
  }
})

test("a real ctrl+c press only warns and names ctrl+c", async () => {
  // Review of PR #88 (round 3): the other key tests drive ctrl+d and the
  // leader sequence; this one presses the actual ctrl+c so the primary exit
  // key has its own coverage — and the toast must name it, not the ctrl+d
  // binding that shares the command.
  const app = await mountApp()
  const setup = app.setup
  try {
    setup.mockInput.pressKey("c", { ctrl: true })
    await setup.waitForFrame((frame) => frame.includes("Press ctrl+c again to exit"))
    expect(setup.renderer.isDestroyed).toBe(false)
    expect(setup.captureCharFrame()).not.toContain("Press ctrl+d again")

    setup.mockInput.pressKey("c", { ctrl: true })
    await app.task
  } finally {
    await app.dispose()
  }
})

test("the command palette lists the exit keys against Exit the app", async () => {
  // Review of PR #88 (round 3): the exit binding used to be an inline
  // function, which the keymap does not associate with a command — the
  // palette row lost its "ctrl+c, ctrl+d, ctrl+x q" footer and which-key its
  // "System" group and title. The footer is rendered from the registered
  // string-command binding, so read it back through the real palette.
  const app = await mountApp(100)
  const setup = app.setup
  try {
    app.api()?.keymap.dispatchCommand("command.palette.show")
    await setup.renderOnce()
    // The palette's filter input focuses on a 1ms timer.
    await setup.waitForFrame((frame) => frame.includes("Commands"))
    await waitFocused(setup)
    await setup.mockInput.typeText("exit")
    await setup.waitForFrame((frame) => frame.includes("Exit the app"))
    const frame = setup.captureCharFrame()
    expect(frame).toContain("ctrl+c, ctrl+d, ctrl+x q")
  } finally {
    await app.dispose()
  }
})

test("which-key groups the exit keys under System with their title", async () => {
  // Same regression as the palette footer, read from the active-key metadata
  // which-key renders its label and group from.
  const app = await mountApp()
  try {
    const keys = app
      .api()
      ?.keymap.getActiveKeys({ includeMetadata: true })
      .filter((key) => key.command === "app.exit")
    expect(keys?.length).toBe(2)
    for (const key of keys ?? []) {
      expect(key.commandAttrs?.title).toBe("Exit the app")
      expect(key.commandAttrs?.category).toBe("System")
    }
  } finally {
    await app.dispose()
  }
})

test("leader q names the whole sequence in the exit toast", async () => {
  // Review of PR #88: ctx.event is only the last key of a sequence, so the
  // leader binding used to toast "Press q again to exit" — and plain q only
  // types into the prompt. The toast must show the full "ctrl+x q".
  const app = await mountApp(100)
  const setup = app.setup
  try {
    setup.mockInput.pressKey("x", { ctrl: true })
    await setup.renderOnce()
    // The leader key is pending, not yet an exit attempt: nothing toasted.
    expect(setup.captureCharFrame()).not.toContain("again to exit")
    setup.mockInput.pressKey("q")
    await setup.waitForFrame((frame) => frame.includes("Press ctrl+x q again to exit"))
    expect(setup.renderer.isDestroyed).toBe(false)
    expect(setup.captureCharFrame()).not.toContain("Press q again")

    // Second press inside the window exits through the same binding.
    setup.mockInput.pressKey("x", { ctrl: true })
    await setup.renderOnce()
    setup.mockInput.pressKey("q")
    await app.task
  } finally {
    await app.dispose()
  }
})

test("fatal startup errors set a nonzero exit after scoped cleanup", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, useThread: false })
  const core = await import("@opentui/core")
  await mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
  const events = createEventSource()
  const calls = createFetch((url) => {
    if (url.pathname === "/config")
      return json(
        {
          name: "ConfigRemoteAuthError",
          data: {
            url: "https://example.com",
            remote: "https://config.example.com/opencode.json",
          },
        },
        { status: 400 },
      )
    return undefined
  })
  let disposes = 0
  const originalWrite = process.stderr.write.bind(process.stderr)
  const originalExitCode = process.exitCode ?? 0
  let stderr = ""

  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        url: "http://test",
        directory,
        config: createTuiResolvedConfig({ plugin_enabled: {} }),
        fetch: calls.fetch,
        events: events.source,
        args: {},
        pluginHost: {
          async start() {},
          async dispose() {
            disposes++
          },
        },
      }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
    )

    await task
    expect(stderr).toContain("Run `fcode auth login https://example.com` to re-authenticate.")
    expect(stderr).not.toContain("Unexpected server error")
    expect(process.exitCode).toBe(1)
    expect(setup.renderer.isDestroyed).toBe(true)
    expect(disposes).toBe(1)
  } finally {
    process.stderr.write = originalWrite
    process.exitCode = originalExitCode
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    mock.restore()
  }
})
