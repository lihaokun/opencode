/** @jsxImportSource @opentui/solid */
import { testRender, useRenderer } from "@opentui/solid"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../../src/keymap"
import { expect, test } from "bun:test"
import { onCleanup, onMount, type ParentProps } from "solid-js"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { tmpdir } from "../../fixture/fixture"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import type { Message } from "@opencode-ai/sdk/v2"

// Issue #69: the Message Actions menu must not put the destructive action
// first, and choosing Revert must confirm before reverting. Rendered with the
// real DialogSelect/DialogConfirm over a stubbed sync store; the revert call
// goes through the real SDK client against a stub fetch, so the component's
// actual call path is what gets asserted.

type Store = ReturnType<typeof import("../../../src/context/sync").useSync>

// One fixed clock for every fixture. The old fixture read Date.now() per
// message, so a millisecond tick between two reads could make msg_1 and
// msg_2 share or swap an ordering and the "2 messages" count flake (review of
// PR #88, round 3).
const T0 = 1_700_000_000_000

const userMessage = (overrides: Partial<Message> = {}): Message =>
  ({
    id: "msg_1",
    sessionID: "ses_1",
    role: "user",
    agent: "build",
    model: { providerID: "test", modelID: "test-model" },
    time: { created: T0 },
    ...overrides,
  }) as Message

// The deletion set spans roles — the server's cleanup removes boundary and
// everything after regardless of role — so the fixture must be able to build
// assistant rows too, or "assistants are counted" cannot be asserted.
const assistantMessage = (overrides: Partial<Message> = {}): Message =>
  ({ ...userMessage(), role: "assistant", ...overrides }) as Message

async function mountDialogMessage(input: {
  messages: Message[]
  parts?: Record<string, Array<{ id: string; sessionID: string; messageID: string; type: "text"; text: string }>>
  openMessageID?: string
  revert?: object
  timeline?: boolean
}) {
  const revertCalls: string[] = []
  const [
    { SyncContext, useSync },
    { SDKProvider },
    { RouteProvider },
    { DialogProvider, useDialog },
    { ThemeProvider },
    { ToastProvider },
    { DialogMessage },
    { DialogTimeline },
    { KVProvider },
    { TuiConfigProvider },
  ] = await Promise.all([
    import("../../../src/context/sync"),
    import("../../../src/context/sdk"),
    import("../../../src/context/route"),
    import("../../../src/ui/dialog"),
    import("../../../src/context/theme"),
    import("../../../src/ui/toast"),
    import("../../../src/routes/session/dialog-message"),
    import("../../../src/routes/session/dialog-timeline"),
    import("../../../src/context/kv"),
    import("../../../src/config"),
  ])
  // await using: the directory is removed when the test body ends. The
  // renderer is destroyed in each test's finally, before that.
  await using tmp = await tmpdir()
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), "{}")

  function Opener(props2: { messageID: string }) {
    const dialog = useDialog()
    onMount(() => {
      dialog.replace(() =>
        input.timeline ? (
          <DialogTimeline sessionID="ses_1" onMove={() => {}} />
        ) : (
          <DialogMessage messageID={props2.messageID} sessionID="ses_1" />
        ),
      )
    })
    return null
  }

  function WithKeymap(props2: ParentProps) {
    const renderer = useRenderer()
    const resolvedConfig = createTuiResolvedConfig({ plugin_enabled: {} })
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const off = registerOpencodeKeymap(keymap, renderer, resolvedConfig)
    onCleanup(off)
    // The confirm copy names the redo shortcut through useCommandShortcut,
    // which reads the registered binding for session.redo — in the app that
    // binding is the Session route's. Register it here so the dialog under
    // test sees the real key (<leader>r) rather than an empty string.
    const offRedo = keymap.registerLayer({
      commands: [{ name: "session.redo", title: "Redo", run() {} }],
      bindings: resolvedConfig.keybinds.gather("session", ["session.redo"]),
    })
    onCleanup(offRedo)
    return <OpencodeKeymapProvider keymap={keymap}>{props2.children}</OpencodeKeymapProvider>
  }

  function Harness() {
    const syncStub = {
      data: {
        message: { ses_1: input.messages },
        part: input.parts ?? {},
      },
      // The dialog reads session.revert to count only visible messages; the
      // stub answers for the one session the harness mounts.
      session: { get: () => (input.revert ? { id: "ses_1", revert: input.revert } : undefined) },
    } as unknown as Store

    // The real SDK client over a stub fetch: session.revert goes out as POST
    // /session/{id}/revert, recorded here.
    const stubFetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname.endsWith("/revert")) {
        revertCalls.push(url.pathname)
      }
      return new Response(JSON.stringify({}), { headers: { "content-type": "application/json" } })
    }) as typeof fetch

    return (
      <TestTuiContexts directory={tmp.path} paths={{ home: tmp.path, state, worktree: tmp.path }}>
        <WithKeymap>
          <RouteProvider initialRoute={{ type: "session", sessionID: "ses_1" }}>
            <TuiConfigProvider config={createTuiResolvedConfig({ plugin_enabled: {} })}>
              <KVProvider>
                <ThemeProvider mode="dark">
                  <ToastProvider>
                    <SDKProvider url="http://test" fetch={stubFetch}>
                      <SyncContext.Provider value={syncStub}>
                        <DialogProvider>
                          <Opener messageID={input.openMessageID ?? input.messages[0]!.id} />
                          <box width={80} height={20} />
                        </DialogProvider>
                      </SyncContext.Provider>
                    </SDKProvider>
                  </ToastProvider>
                </ThemeProvider>
              </KVProvider>
            </TuiConfigProvider>
          </RouteProvider>
        </WithKeymap>
      </TestTuiContexts>
    )
  }

  const app = await testRender(() => <Harness />, { width: 100, height: 30 })
  return { app, revertCalls }
}

async function wait(app: { captureCharFrame(): string }, fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) {
      throw new Error(`timed out. frame:\n${app.captureCharFrame()}`)
    }
    await Bun.sleep(10)
  }
}

/** Open the menu, move to Revert (third item), submit. */
async function chooseRevert(app: Awaited<ReturnType<typeof mountDialogMessage>>["app"]) {
  await wait(app, () => app.captureCharFrame().includes("Message Actions"))
  app.mockInput.pressKey("ARROW_DOWN")
  await Bun.sleep(30)
  app.mockInput.pressKey("ARROW_DOWN")
  await Bun.sleep(30)
  app.mockInput.pressEnter()
}

test("menu lists Copy first, not Revert", async () => {
  const mounted = await mountDialogMessage({ messages: [userMessage()] })
  const { app } = mounted

  try {
    await wait(app, () => app.captureCharFrame().includes("Message Actions"))
    const frame = app.captureCharFrame()
    const copyAt = frame.indexOf("Copy")
    const forkAt = frame.indexOf("Fork")
    const revertAt = frame.indexOf("Revert")
    expect(copyAt).toBeGreaterThan(-1)
    expect(forkAt).toBeGreaterThan(copyAt)
    expect(revertAt).toBeGreaterThan(forkAt)
  } finally {
    app.renderer.destroy()
  }
})

test("choosing Revert opens a confirm dialog and only reverts after confirm", async () => {
  const mounted = await mountDialogMessage({
    messages: [userMessage(), userMessage({ id: "msg_2" }), userMessage({ id: "msg_3" })],
  })
  const { app, revertCalls } = mounted

  try {
    await chooseRevert(app)
    await wait(app, () => app.captureCharFrame().includes("Confirm Revert"))
    expect(revertCalls).toEqual([])
    // Confirm starts on Cancel (review of PR #88, round 3): reaching
    // Confirm takes a deliberate left/right first.
    app.mockInput.pressKey("ARROW_RIGHT")
    await Bun.sleep(30)
    app.mockInput.pressEnter()
    await wait(app, () => revertCalls.length === 1)
    expect(revertCalls[0]).toContain("/session/ses_1/revert")
  } finally {
    app.renderer.destroy()
  }
})

test("a second return on the confirm dialog cancels instead of reverting", async () => {
  // Review of PR #88 (round 3): return on the Revert menu item opened the
  // confirm dialog with Confirm already active, so a habitual second return
  // committed an irreversible revert. Return now lands on Cancel.
  const mounted = await mountDialogMessage({
    messages: [userMessage(), userMessage({ id: "msg_2" })],
  })
  const { app, revertCalls } = mounted

  try {
    await chooseRevert(app)
    await wait(app, () => app.captureCharFrame().includes("Confirm Revert"))
    app.mockInput.pressEnter()
    await wait(app, () => !app.captureCharFrame().includes("Confirm Revert"))
    await Bun.sleep(100)
    expect(revertCalls).toEqual([])
  } finally {
    app.renderer.destroy()
  }
})

test("canceling the confirm dialog leaves the session untouched", async () => {
  const mounted = await mountDialogMessage({
    messages: [userMessage(), userMessage({ id: "msg_2" })],
  })
  const { app, revertCalls } = mounted

  try {
    await chooseRevert(app)
    await wait(app, () => app.captureCharFrame().includes("Confirm Revert"))
    // Escape closes the dialog without an answer: nothing is reverted.
    app.mockInput.pressEscape()
    await Bun.sleep(100)
    expect(revertCalls).toEqual([])
  } finally {
    app.renderer.destroy()
  }
})

test("confirm copy names the count and the undo key", async () => {
  const mounted = await mountDialogMessage({
    messages: [userMessage(), userMessage({ id: "msg_2" }), userMessage({ id: "msg_3" })],
  })
  const { app } = mounted

  try {
    await chooseRevert(app)
    await wait(app, () => app.captureCharFrame().includes("Confirm Revert"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("3 messages (starting with this one)")
    // The redo key is read from the live keymap (session.redo's registered
    // binding), not hard-coded — here the default <leader>r renders as
    // "ctrl+x r".
    expect(frame).toContain("restore with ctrl+x r (or /redo)")
  } finally {
    app.renderer.destroy()
  }
})

test("single-message session counts the message itself, not zero", async () => {
  // Review of PR #88: the server deletes the selected message too (the
  // revert boundary lands on it), so a one-message session must say
  // "1 message (starting with this one)" — not "0 messages after this one".
  const mounted = await mountDialogMessage({ messages: [userMessage()] })
  const { app } = mounted

  try {
    await chooseRevert(app)
    await wait(app, () => app.captureCharFrame().includes("Confirm Revert"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("1 message (starting with this one)")
    expect(frame).not.toContain("0 messages")
  } finally {
    app.renderer.destroy()
  }
})

test("interleaved turns count assistants from the selected message on", async () => {
  // Review of PR #88: the deletion set includes assistants after the
  // boundary. Real interleaved history (user, assistant, user*, assistant):
  // selecting the second user message removes it plus its answer — and the
  // assistant rows are what a user-only-count regression would drop.
  const mounted = await mountDialogMessage({
    messages: [
      userMessage(),
      assistantMessage({ id: "msg_1a" }),
      userMessage({ id: "msg_2", time: { created: T0 + 2 } }),
      assistantMessage({ id: "msg_2a", time: { created: T0 + 3 } }),
    ],
    openMessageID: "msg_2",
  })
  const { app } = mounted

  try {
    await chooseRevert(app)
    await wait(app, () => app.captureCharFrame().includes("Confirm Revert"))
    // Selected msg_2 (index 2 of 4): msg_2, msg_2a are removed — 2 messages,
    // not 1, because the assistant answer counts too.
    const frame = app.captureCharFrame()
    expect(frame).toContain("2 messages (starting with this one)")
  } finally {
    app.renderer.destroy()
  }
})

test("an active revert hides the already-reverted tail from the count", async () => {
  // Review of PR #88 (round 2): the store keeps reverted messages, so a revert
  // from an earlier message must not count the tail the user already accepted
  // as gone. History: u1, a1, u2, a2, u3, a3 with an active revert at u3;
  // selecting u2 removes u2 and a2 as far as the user can see — "2 messages",
  // not 4.
  const mounted = await mountDialogMessage({
    messages: [
      userMessage(),
      assistantMessage({ id: "msg_1a" }),
      userMessage({ id: "msg_2", time: { created: T0 + 2 } }),
      assistantMessage({ id: "msg_2a", time: { created: T0 + 3 } }),
      userMessage({ id: "msg_3", time: { created: T0 + 4 } }),
      assistantMessage({ id: "msg_3a", time: { created: T0 + 5 } }),
    ],
    openMessageID: "msg_2",
    revert: { messageID: "msg_3", messageTimeCreated: T0 + 4 },
  })
  const { app } = mounted

  try {
    await chooseRevert(app)
    await wait(app, () => app.captureCharFrame().includes("Confirm Revert"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("2 messages (starting with this one)")
    expect(frame).not.toContain("4 messages")
  } finally {
    app.renderer.destroy()
  }
})

test("a message hidden by the active revert has no Revert action", async () => {
  // Review of PR #88 (round 3): opening the menu on the revert boundary (or a
  // later message — the timeline used to list them) offered "Revert" with a
  // "This will remove 0 messages" confirm. The action is dropped instead.
  const mounted = await mountDialogMessage({
    messages: [userMessage(), userMessage({ id: "msg_2", time: { created: T0 + 2 } })],
    openMessageID: "msg_2",
    revert: { messageID: "msg_2", messageTimeCreated: T0 + 2 },
  })
  const { app, revertCalls } = mounted

  try {
    await wait(app, () => app.captureCharFrame().includes("Message Actions"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("Copy")
    expect(frame).not.toContain("Revert")
    expect(revertCalls).toEqual([])
  } finally {
    app.renderer.destroy()
  }
})

test("the timeline lists only messages not hidden by the active revert", async () => {
  // Review of PR #88 (round 3): DialogTimeline listed every user message,
  // including the revert boundary and the tail after it, and opening one of
  // those offered "Revert" with a "0 messages" confirm. Hidden messages are
  // filtered out of the timeline.
  const text = (messageID: string, value: string) => ({
    id: `part_${messageID}`,
    sessionID: "ses_1",
    messageID,
    type: "text" as const,
    text: value,
  })
  const mounted = await mountDialogMessage({
    messages: [
      userMessage(),
      userMessage({ id: "msg_2", time: { created: T0 + 2 } }),
      userMessage({ id: "msg_3", time: { created: T0 + 4 } }),
    ],
    parts: {
      msg_1: [text("msg_1", "first question")],
      msg_2: [text("msg_2", "second question")],
      msg_3: [text("msg_3", "third question")],
    },
    revert: { messageID: "msg_3", messageTimeCreated: T0 + 4 },
    timeline: true,
  })
  const { app } = mounted

  try {
    await wait(app, () => app.captureCharFrame().includes("Timeline"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("first question")
    expect(frame).toContain("second question")
    expect(frame).not.toContain("third question")
  } finally {
    app.renderer.destroy()
  }
})

test("stale messages add the snapshot warning to the confirm copy", async () => {
  const mounted = await mountDialogMessage({
    messages: [userMessage({ time: { created: T0 - 8 * 24 * 60 * 60 * 1000 } }), userMessage({ id: "msg_2" })],
  })
  const { app } = mounted

  try {
    await chooseRevert(app)
    await wait(app, () => app.captureCharFrame().includes("Confirm Revert"))
    const frame = app.captureCharFrame()
    expect(frame).toContain("older than 7 days")
    // Review of PR #88 (round 2): the stale line was appended after a
    // trailing period, which rendered "...new message.." — one period only.
    expect(frame).not.toContain("..")
  } finally {
    app.renderer.destroy()
  }
})
