import { afterEach, describe, expect, mock } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Layer } from "effect"
import { BackgroundJob } from "@/background/job"
import { Session as SessionNs } from "@/session/session"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(Layer.mergeAll(LayerNode.compile(LayerNode.group([SessionNs.node, BackgroundJob.node])), httpApiLayer))

afterEach(async () => {
  mock.restore()
  await disposeAllInstances()
})

describe("session action routes", () => {
  it.instance(
    "session routes expose metadata on create, update, get, and fork",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "Content-Type": "application/json" }

        const created = yield* requestInDirectory("/session", test.directory, {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: "meta-session",
            metadata: { source: "sdk", trace: { id: "abc" } },
          }),
        })
        expect(created.status).toBe(200)

        const session = (yield* created.json) as SessionNs.Info
        expect(session.metadata).toEqual({ source: "sdk", trace: { id: "abc" } })

        const updated = yield* requestInDirectory(`/session/${session.id}`, test.directory, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ metadata: { source: "sdk", trace: { id: "def" }, tags: ["one"] } }),
        })
        expect(updated.status).toBe(200)

        const next = (yield* updated.json) as SessionNs.Info
        expect(next.metadata).toEqual({ source: "sdk", trace: { id: "def" }, tags: ["one"] })

        const fetched = yield* requestInDirectory(`/session/${session.id}`, test.directory)
        expect(fetched.status).toBe(200)
        expect(((yield* fetched.json) as SessionNs.Info).metadata).toEqual(next.metadata)

        const forked = yield* requestInDirectory(`/session/${session.id}/fork`, test.directory, {
          method: "POST",
          headers,
          body: JSON.stringify({}),
        })
        expect(forked.status).toBe(200)

        const fork = (yield* forked.json) as SessionNs.Info
        expect(fork.metadata).toEqual(next.metadata)

        const reset = yield* requestInDirectory(`/session/${session.id}`, test.directory, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ metadata: {} }),
        })
        expect(reset.status).toBe(200)
        expect(((yield* reset.json) as SessionNs.Info).metadata).toEqual({})

        yield* SessionNs.Service.use((svc) => svc.remove(fork.id).pipe(Effect.ignore))
        yield* SessionNs.Service.use((svc) => svc.remove(session.id).pipe(Effect.ignore))
      }),
    { git: true },
  )

  it.instance(
    "abort route returns success",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* Effect.acquireRelease(SessionNs.use.create({}), (created) =>
          SessionNs.use.remove(created.id).pipe(Effect.ignore),
        )

        const res = yield* requestInDirectory(`/session/${session.id}/abort`, test.directory, { method: "POST" })

        expect(res.status).toBe(200)
        expect(yield* res.json).toBe(true)
      }),
    { git: true },
  )

  // PR #88 review: the abort route is the TUI's esc (own run only) and also
  // the teardown path for fcode run's agent-wait ceiling, ACP close/cancel and
  // the TUI's /undo (whole tree). The ceiling fires with the root already
  // idle, so an own-run-only abort is a no-op there and a stuck subagent would
  // leak; `cascade=true` is what reaches it. Both forms are pinned here with
  // an idle root and a running descendant job, which is exactly that shape.
  describe("abort cascade", () => {
    const abortCase = (query: string, expected: "running" | "cancelled") =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const sessions = yield* SessionNs.Service
        const background = yield* BackgroundJob.Service
        const root = yield* Effect.acquireRelease(sessions.create({ title: "idle root" }), (created) =>
          sessions.remove(created.id).pipe(Effect.ignore),
        )
        const child = yield* Effect.acquireRelease(
          sessions.create({ parentID: root.id, title: "stuck subagent" }),
          (created) => sessions.remove(created.id).pipe(Effect.ignore),
        )
        const release = yield* Deferred.make<void>()
        yield* background.start({
          id: child.id,
          type: "agent",
          title: "hang",
          metadata: { parentSessionId: root.id, sessionId: child.id },
          // A Deferred resolves its await with void; the job's run must yield a
          // string like every other background run here.
          run: Deferred.await(release).pipe(Effect.as("done")),
        })

        const res = yield* requestInDirectory(`/session/${root.id}/abort${query}`, test.directory, {
          method: "POST",
        })
        expect(res.status).toBe(200)
        expect(yield* res.json).toBe(true)

        expect((yield* background.get(child.id))?.status).toBe(expected)
        yield* Deferred.succeed(release, undefined)
      })

    it.instance("without the flag only the session's own run is interrupted", () => abortCase("", "running"), {
      git: true,
    })

    it.instance("cascade=true also cancels the descendant job", () => abortCase("?cascade=true", "cancelled"), {
      git: true,
    })
  })

  // The experimental background route went with the foreground path it served:
  // subagents are asynchronous now, so there is nothing to move to the
  // background. Nothing replaces it, so there is nothing left to assert here.
})
