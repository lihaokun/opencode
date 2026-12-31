// GlobalBus materialization, EventV2Bridge ordering, SSE HEAD/filtering, and scope header tests
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { NodeServices } from "@effect/platform-node"
import { Context, Effect, Exit, Layer, Option, Schema, Scope } from "effect"
import { HttpClient, HttpRouter, HttpServer } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/unstable/httpapi"
import { Socket } from "effect/unstable/socket"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { SessionTreeActivityEvent } from "@opencode-ai/schema/session-tree-activity-event"
import { Auth } from "../../src/auth"
import {
  createBridgedFrame,
  deepFreezeJson,
  EVENT_V2_BRIDGE,
  frameDomainOf,
  GlobalBus,
  type GlobalEvent,
  isBridgedFrame,
  resolvePayloadId,
  snapshotNativeFrame,
  tagFrameDomain,
} from "../../src/bus/global"
import { Config } from "../../src/config/config"
import { Workspace } from "../../src/control-plane/workspace"
import { InstanceRef, provideWorkspace } from "../../src/effect/instance-ref"
import { PermissionV1 } from "@opencode-ai/schema/permission-v1"
import { QuestionV1 } from "@opencode-ai/schema/question-v1"
import { SessionStatus } from "../../src/session/status"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Installation } from "../../src/installation"
import { InstanceStore } from "../../src/project/instance-store"
import { ServerAuth } from "../../src/server/auth"
import { RootHttpApi } from "../../src/server/routes/instance/httpapi/api"
import { EventApi } from "../../src/server/routes/instance/httpapi/groups/event"
import { controlHandlers } from "../../src/server/routes/instance/httpapi/handlers/control"
import { controlPlaneHandlers } from "../../src/server/routes/instance/httpapi/handlers/control-plane"
import { eventHandlers, readDisposedFrame } from "../../src/server/routes/instance/httpapi/handlers/event"
import { globalHandlers, readNativeGlobalFrame } from "../../src/server/routes/instance/httpapi/handlers/global"
import { Authorization, authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { InstanceContextMiddleware, instanceContextLayer } from "../../src/server/routes/instance/httpapi/middleware/instance-context"
import { schemaErrorLayer } from "../../src/server/routes/instance/httpapi/middleware/schema-error"
import {
  WorkspaceRouteContext,
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
  decodeHeaderDirectory,
  workspaceRoutingLayer,
} from "../../src/server/routes/instance/httpapi/middleware/workspace-routing"
import { EXPECTED_SCOPE_HEADER, SCOPE_HEADER, encodeScopeHeader, parseExpectedScope } from "../../src/server/shared/scope-header"
import { Session } from "../../src/session/session"
import { SessionID } from "../../src/session/schema"
import { Permission } from "../../src/permission"
import { Question } from "../../src/question"

describe("GlobalBus materialization and ordering", () => {
  test("projects server.instance.disposed via closed schema and freezes snapshots safely", () => {
    const payload: Record<string, unknown> = {
      id: "evt_fixed",
      type: "server.instance.disposed",
      extra: 1n,
      properties: { directory: "/repo/a", ignored: 123 },
    }
    const snap = snapshotNativeFrame({ directory: "global", payload })
    expect(snap).toBeDefined()
    expect(snap?.directory).toBe("/repo/a")
    expect(snap?.payload).toEqual({
      id: "evt_fixed",
      type: "server.instance.disposed",
      properties: { directory: "/repo/a" },
    })
    expect(Object.isFrozen(snap)).toBe(true)
    expect(Object.isFrozen(snap?.payload)).toBe(true)
  })

  test("enforces valid EventV2.ID on global.disposed and handles cyclic unserializable extra fields", () => {
    const isEvtId = Schema.is(EventV2.ID)
    const payload: Record<string, unknown> = { id: "not_an_evt_id", type: "global.disposed", extra: 1n }
    payload.syncEvent = payload
    const snap1 = snapshotNativeFrame({ directory: "", payload })
    const snap2 = snapshotNativeFrame({ directory: "", payload })
    expect(snap1).toBeDefined()
    expect(snap1?.directory).toBe("global")
    expect(snap1?.payload.properties).toEqual({})
    expect(isEvtId(snap1?.payload.id)).toBe(true)
    expect(snap1?.payload.id).toBe(snap2?.payload.id)

    const frozen = Object.freeze({ type: "global.disposed" })
    const id1 = resolvePayloadId(frozen, undefined, false)
    const id2 = resolvePayloadId(frozen, undefined, true)
    expect(isEvtId(id1)).toBe(true)
    expect(id2).toBe(id1)
  })

  test("drops unserializable frames safely and preserves strict FIFO while isolating failing listeners", () => {
    expect(
      snapshotNativeFrame({ directory: "/a", payload: { type: "custom.evt", properties: { bad: 1n } } }),
    ).toBeUndefined()

    const sysSeen: string[] = []
    const ordSeen: string[] = []
    const offThrow = GlobalBus.onSystemEvent(() => {
      throw new Error("boom")
    })
    const offSys = GlobalBus.onSystemEvent((ev) => {
      sysSeen.push(ev.payload.type)
    })
    const ordListener = (ev: GlobalEvent) => {
      ordSeen.push(ev.payload.type)
    }
    GlobalBus.on("event", ordListener)
    try {
      let typeReads = 0
      const e2: GlobalEvent = {
        directory: "/d",
        payload: {
          get type() {
            typeReads += 1
            if (typeReads === 1) {
              GlobalBus.emit("event", { directory: "/d", payload: { type: "e3", properties: {} } })
            }
            return "e2"
          },
          properties: {},
        },
      }
      GlobalBus.emit("event", { directory: "/d", payload: { type: "e1", properties: {} } })
      GlobalBus.emit("event", e2)
      expect(sysSeen).toEqual(["e1", "e2", "e3"])
      expect(ordSeen).toEqual(["e1", "e2", "e3"])
    } finally {
      offThrow()
      offSys()
      GlobalBus.off("event", ordListener)
    }
  })

  test("blocks session.tree.activity on GlobalBus native global handler and checks bridge markers safely", () => {
    const forgedActivity: GlobalEvent = {
      directory: "global",
      payload: {
        type: SessionTreeActivityEvent.Activity.type,
        properties: { rootID: "ses_1", sessionID: "ses_1", active: 1 },
      },
    }
    expect(readNativeGlobalFrame(forgedActivity)).toBeUndefined()

    const mutableFake = {
      directory: "/a",
      payload: { type: "server.instance.disposed", properties: { directory: "/a" } },
      [EVENT_V2_BRIDGE]: true,
    }
    expect(isBridgedFrame(mutableFake)).toBe(false)
    expect(readDisposedFrame(mutableFake, "/a")?.type).toBe("server.instance.disposed")

    const unreadable = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("trap")
        },
      },
    )
    expect(isBridgedFrame(unreadable)).toBe(false)
    expect(snapshotNativeFrame(unreadable)).toBeUndefined()
  })
})

describe("EventV2Bridge and scope-header P2 contracts", () => {
  test("encodes and parses scope headers safely including non-ASCII directories", () => {
    const ascii = encodeScopeHeader("/tmp/工作区/a%20b", undefined, false)
    expect(/^[\x20-\x7e]+$/.test(ascii)).toBe(true)
    expect(JSON.parse(ascii)).toEqual(["dir", "/tmp/工作区/a%20b", false])

    const wsFixed = encodeScopeHeader("/tmp/a", "wrk_1", true)
    expect(JSON.parse(wsFixed)).toEqual(["ws", "wrk_1", true])

    expect(parseExpectedScope(JSON.stringify(["dir", "/tmp/工作区"]))).toBe(JSON.stringify(["dir", "/tmp/工作区"]))
    expect(parseExpectedScope(JSON.stringify(["ws", "wrk_1"]))).toBe(JSON.stringify(["ws", "wrk_1"]))
    expect(parseExpectedScope(JSON.stringify(["bad", "x"]))).toBeUndefined()
    expect(parseExpectedScope("not-json")).toBeUndefined()
    expect(SCOPE_HEADER).toBe("x-opencode-scope")
    expect(EXPECTED_SCOPE_HEADER).toBe("x-opencode-expected-scope")

    expect(decodeHeaderDirectory("%2Ftmp%2Fa%2520b")).toBe("/tmp/a%20b")
    expect(decodeHeaderDirectory("%E0%A4%A")).toBe("%E0%A4%A")
  })

  test("EventV2Bridge.onNativeEvent fans out in L0 order and skips bridged frames", async () => {
    const scope = Scope.makeUnsafe("sequential")
    let offNative: (() => void) | undefined
    let offPub: (() => void) | undefined
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface

      const received: string[] = []
      let resolveNative!: () => void
      const nativeSeen = new Promise<void>((resolve) => {
        resolveNative = resolve
      })
      offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
        received.push(frame.payload.type)
        if (frame.payload.type === "server.instance.disposed") resolveNative()
      })
      offPub = bridged.onPublishedSync((ev) => {
        received.push(`v2:${ev.type}`)
      })

      const LiveTest = EventV2.define({ type: "test.bridge.live", schema: { n: Schema.Number } })
      bridged.publishSync(LiveTest, { n: 1 })
      GlobalBus.emit("event", {
        directory: "/native",
        payload: { type: "server.instance.disposed", properties: { directory: "/native" } },
      })
      await nativeSeen

      expect(received).toEqual(["v2:test.bridge.live", "server.instance.disposed"])
    } finally {
      offNative?.()
      offPub?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("readDisposedFrame isolates foreign workspace disposals sharing the same directory", () => {
    const foreignFrame = {
      directory: "/app",
      workspace: "ws_b",
      payload: { type: "server.instance.disposed", properties: { directory: "/app" } },
    }
    const matchingFrame = {
      directory: "/app",
      workspace: "ws_a",
      payload: { type: "server.instance.disposed", properties: { directory: "/app" } },
    }
    const localFrame = {
      directory: "/app",
      payload: { type: "server.instance.disposed", properties: { directory: "/app" } },
    }
    expect(readDisposedFrame(foreignFrame, "/app", "ws_a")).toBeUndefined()
    expect(readDisposedFrame(foreignFrame, "/app", undefined)).toBeUndefined()
    expect(readDisposedFrame(matchingFrame, "/app", "ws_a")?.type).toBe("server.instance.disposed")
    expect(readDisposedFrame(localFrame, "/app", "ws_a")?.type).toBe("server.instance.disposed")
    expect(readDisposedFrame(localFrame, "/app", undefined)?.type).toBe("server.instance.disposed")
  })

  test("aborting established /event and /global/event SSE requests releases subscriptions and global connected carries directory", async () => {
    let activeSyncSubs = 0
    const mockEvents = {
      publishSync: (definition: { type: string }, data: unknown, options?: { id?: string }) =>
        ({ id: options?.id ?? "", type: definition.type, data }) as never,
      listenSync: () => () => {},
      onPublishedSync: () => {
        activeSyncSubs += 1
        let active = true
        return () => {
          if (!active) return
          active = false
          activeSyncSubs -= 1
        }
      },
      onSequenceChange: () => () => {},
      runOrderedSync: (run: () => void) => run(),
    } as unknown as EventV2.Interface

    // 1. /global/event
    const globalLayer = HttpApiBuilder.layer(RootHttpApi).pipe(
      Layer.provide([controlHandlers, controlPlaneHandlers, globalHandlers]),
      Layer.provide([authorizationLayer, schemaErrorLayer]),
      HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(NodeServices.layer),
      Layer.provide(Layer.mock(Auth.Service)({})),
      Layer.provide(Layer.mock(Config.Service)({})),
      Layer.provide(Layer.succeed(EventV2Bridge.Service, mockEvents)),
      Layer.provide(Layer.mock(MoveSession.Service)({})),
      Layer.provide(ServerAuth.Config.configLayer({ password: Option.none(), username: "opencode" })),
      Layer.provide(Layer.mock(Installation.Service)({ method: () => Effect.succeed("curl" as const) })),
    )
    const globalWeb = HttpRouter.toWebHandler(globalLayer, { disableLogger: true })
    try {
      const ac = new AbortController()
      const res = await globalWeb.handler(new Request("http://localhost/global/event", { signal: ac.signal }))
      expect(res.status).toBe(200)
      expect(activeSyncSubs).toBe(1)

      const reader = res.body!.getReader()
      const firstChunk = await reader.read()
      const text = new TextDecoder().decode(firstChunk.value)
      const dataLine = text.split("\n").find((l) => l.startsWith("data:"))!
      const parsed = JSON.parse(dataLine.slice(5).trim()) as { directory?: string; payload?: { type?: string } }
      expect(parsed.directory).toBe("global")
      expect(parsed.payload?.type).toBe("server.connected")

      // Abort WITHOUT calling reader.cancel() — subscriptions must be released immediately
      ac.abort()
      expect(activeSyncSubs).toBe(0)
      reader.releaseLock()
    } finally {
      await globalWeb.dispose()
    }

    // 2. /event
    const eventLayer = HttpApiBuilder.layer(EventApi).pipe(
      Layer.provide(eventHandlers),
      Layer.provide(
        Layer.succeed(
          InstanceContextMiddleware,
          InstanceContextMiddleware.of((eff) =>
            eff.pipe(Effect.provideService(InstanceRef, { directory: "/app", worktree: "/app", project: { id: "p" } } as never)),
          ),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          WorkspaceRoutingMiddleware,
          WorkspaceRoutingMiddleware.of((eff) =>
            eff.pipe(Effect.provideService(WorkspaceRouteContext, WorkspaceRouteContext.of({ directory: "/app" }))),
          ),
        ),
      ),
      Layer.provide(Layer.succeed(Authorization, Authorization.of((eff) => eff))),
      HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(NodeServices.layer),
      Layer.provide(Layer.succeed(EventV2Bridge.Service, mockEvents)),
      Layer.provide(Layer.mock(Session.Service)({})),
      Layer.provide(Layer.mock(Workspace.Service)({})),
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
    )
    const eventWeb = HttpRouter.toWebHandler(eventLayer, { disableLogger: true })
    try {
      const ac = new AbortController()
      const res = await eventWeb.handler(new Request("http://localhost/event", { signal: ac.signal }))
      expect(res.status).toBe(200)
      expect(activeSyncSubs).toBe(1)
      const reader = res.body!.getReader()
      await reader.read()
      ac.abort()
      expect(activeSyncSubs).toBe(0)
      reader.releaseLock()
    } finally {
      await eventWeb.dispose()
    }
  })

  test("instance-context middleware enforces expected scope header and stamps x-opencode-scope on responses", async () => {
    const rootID = SessionID.make("ses_scope_root")
    const scopeDir = FSUtil.resolve(path.join(os.tmpdir(), "scope-dir-a"))
    const otherDir = FSUtil.resolve(path.join(os.tmpdir(), "other-dir"))
    const dirCtx = { directory: scopeDir, worktree: scopeDir, project: { id: "p1" } }

    const ScopeTestApi = HttpApi.make("scope-test").add(
      HttpApiGroup.make("session")
        .add(
          HttpApiEndpoint.post("abort", "/session/:sessionID/abort", {
            params: { sessionID: Schema.String },
            query: WorkspaceRoutingQuery,
            success: Schema.Boolean,
          }),
        )
        .middleware(InstanceContextMiddleware)
        .middleware(WorkspaceRoutingMiddleware),
    )

    const scopeHandlers = HttpApiBuilder.group(ScopeTestApi, "session", (handlers) =>
      handlers.handle("abort", () => Effect.succeed(true)),
    )

    const layer = HttpApiBuilder.layer(ScopeTestApi).pipe(
      Layer.provide(scopeHandlers),
      Layer.provide(instanceContextLayer),
      Layer.provide(workspaceRoutingLayer),
      HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(InstanceStore.Service)({
          load: () => Effect.succeed(dirCtx as never),
        }),
      ),
      Layer.provide(Layer.mock(Session.Service)({})),
      Layer.provide(Layer.mock(Workspace.Service)({})),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(() => Effect.die(new Error("unused"))))),
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
    )

    const web = HttpRouter.toWebHandler(layer, { disableLogger: true })
    try {
      const expectedRootScope = JSON.stringify(["dir", scopeDir])
      const okRes = await web.handler(
        new Request(`http://localhost/session/${rootID}/abort?directory=${encodeURIComponent(scopeDir)}`, {
          method: "POST",
          headers: { [EXPECTED_SCOPE_HEADER]: expectedRootScope },
        }),
      )
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get(SCOPE_HEADER)).toBe(encodeScopeHeader(scopeDir, undefined, false))

      const mismatchRes = await web.handler(
        new Request(`http://localhost/session/${rootID}/abort?directory=${encodeURIComponent(scopeDir)}`, {
          method: "POST",
          headers: { [EXPECTED_SCOPE_HEADER]: JSON.stringify(["dir", otherDir]) },
        }),
      )
      expect(mismatchRes.status).toBe(409)
      expect(mismatchRes.headers.get(SCOPE_HEADER)).toBe(encodeScopeHeader(scopeDir, undefined, false))

      const emptyExpectedRes = await web.handler(
        new Request(`http://localhost/session/${rootID}/abort?directory=${encodeURIComponent(scopeDir)}`, {
          method: "POST",
          headers: { [EXPECTED_SCOPE_HEADER]: "" },
        }),
      )
      expect(emptyExpectedRes.status).toBe(409)
    } finally {
      await web.dispose()
    }
  })

  test("EventV2Bridge.onNativeEvent isolates domain-tagged frames across independent DB domains while preserving untagged global lifecycle frames", async () => {
    const scopeA = Scope.makeUnsafe("sequential")
    const scopeB = Scope.makeUnsafe("sequential")
    let offA: (() => void) | undefined
    let offB: (() => void) | undefined
    try {
      const layerA = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const layerB = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctxA = await Effect.runPromise(Layer.buildWithScope(layerA, scopeA))
      const ctxB = await Effect.runPromise(Layer.buildWithScope(layerB, scopeB))
      const eventsA = ctxA.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const eventsB = ctxB.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface

      const seenA: string[] = []
      const seenB: string[] = []
      offA = EventV2Bridge.onNativeEvent(eventsA, (f) => seenA.push(String(f.payload.type)))
      offB = EventV2Bridge.onNativeEvent(eventsB, (f) => seenB.push(String(f.payload.type)))

      GlobalBus.emit(
        "event",
        tagFrameDomain(
          { directory: "/a", workspace: "ws_a", payload: { type: "permission.asked", properties: { id: "p1" } } },
          EventV2.domainTokenOf(eventsA),
        ),
      )
      GlobalBus.emit("event", {
        directory: "global",
        payload: { type: "global.disposed", properties: {} },
      })

      expect(seenA).toEqual(["permission.asked", "global.disposed"])
      expect(seenB).toEqual(["global.disposed"])
    } finally {
      offA?.()
      offB?.()
      await Effect.runPromise(Scope.close(scopeA, Exit.void))
      await Effect.runPromise(Scope.close(scopeB, Exit.void))
    }
  })

  test("GlobalBus.emit guards reentrant payload.id getters even when zero system listeners are attached", () => {
    const delivered: string[] = []
    const onEvent = (ev: GlobalEvent) => {
      delivered.push(String(ev.payload?.type))
    }
    GlobalBus.on("event", onEvent)
    try {
      let emittedB = false
      const payloadA: Record<string, unknown> = { type: "order.A" }
      Object.defineProperty(payloadA, "id", {
        enumerable: true,
        configurable: true,
        get() {
          if (!emittedB) {
            emittedB = true
            GlobalBus.emit("event", { directory: "/a", payload: { id: "id_b", type: "order.B" } })
          }
          return undefined
        },
        set() {},
      })
      GlobalBus.emit("event", { directory: "/a", payload: payloadA })
      expect(delivered).toEqual(["order.A", "order.B"])
    } finally {
      GlobalBus.off("event", onEvent)
    }
  })

  test("EventV2Bridge.onNativeEvent preserves FIFO across mixed reentrant native + EventV2 publishes and drops native session.tree.activity", async () => {
    const scope = Scope.makeUnsafe("sequential")
    let offNative: (() => void) | undefined
    let offPub: (() => void) | undefined
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const LiveC = EventV2.define({ type: "test.mixed.c", schema: { n: Schema.Number } })

      const order: string[] = []
      offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
        const type = String(frame.payload.type)
        order.push(`native:${type}`)
        if (type === "mixed.A") {
          GlobalBus.emit("event", { directory: "/a", payload: { id: "id_b", type: "mixed.B", properties: {} } })
          bridged.publishSync(LiveC, { n: 1 })
        }
      })
      offPub = bridged.onPublishedSync((ev) => {
        order.push(`v2:${ev.type}`)
      })

      GlobalBus.emit("event", {
        directory: "/a",
        payload: {
          type: SessionTreeActivityEvent.Activity.type,
          properties: { rootID: "ses_1", sessionID: "ses_1", active: 0 },
        },
      })
      GlobalBus.emit("event", { directory: "/a", payload: { id: "id_a", type: "mixed.A", properties: {} } })

      expect(order).toEqual(["native:mixed.A", "native:mixed.B", "v2:test.mixed.c"])
    } finally {
      offNative?.()
      offPub?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("GlobalBus admits current native frame before earlier system listeners during active EventV2 drain (A -> B -> C)", async () => {
    const scope = Scope.makeUnsafe("sequential")
    let offEarlier: (() => void) | undefined
    let offNative: (() => void) | undefined
    let offPub: (() => void) | undefined
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const Trigger = EventV2.define({ type: "test.earlier.trigger", schema: { n: Schema.Number } })
      const LiveC = EventV2.define({ type: "test.earlier.c", schema: { n: Schema.Number } })

      const order: string[] = []
      // Register an ordinary system listener BEFORE EventV2Bridge.onNativeEvent
      offEarlier = GlobalBus.onSystemEvent((frame) => {
        if (frame.payload.type === "server.instance.disposed") {
          GlobalBus.emit("event", { directory: "/a", payload: { id: "id_b", type: "earlier.B", properties: {} } })
          bridged.publishSync(LiveC, { n: 2 })
        }
      })
      offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
        order.push(`native:${String(frame.payload.type)}`)
      })
      offPub = bridged.onPublishedSync((ev) => {
        order.push(`v2:${ev.type}`)
        if (ev.type === Trigger.type) {
          GlobalBus.emit("event", {
            directory: "/a",
            payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/a" } },
          })
        }
      })

      bridged.publishSync(Trigger, { n: 1 })

      expect(order).toEqual([
        "v2:test.earlier.trigger",
        "native:server.instance.disposed",
        "native:earlier.B",
        "v2:test.earlier.c",
      ])
    } finally {
      offEarlier?.()
      offNative?.()
      offPub?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("GlobalBus preserves native A -> native B -> EventV2 C order when dispatch starts from an idle EventV2 domain", async () => {
    const scope = Scope.makeUnsafe("sequential")
    let offEarlier: (() => void) | undefined
    let offNative: (() => void) | undefined
    let offPub: (() => void) | undefined
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const LiveC = EventV2.define({ type: "test.idle.start.c", schema: { n: Schema.Number } })

      const order: string[] = []
      offEarlier = GlobalBus.onSystemEvent((frame) => {
        if (frame.payload.type === "idle.start.A") {
          GlobalBus.emit("event", {
            directory: "/a",
            payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/a" } },
          })
          bridged.publishSync(LiveC, { n: 1 })
        }
      })
      offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
        order.push(`native:${String(frame.payload.type)}`)
      })
      offPub = bridged.onPublishedSync((ev) => {
        order.push(`v2:${ev.type}`)
      })

      GlobalBus.emit("event", {
        directory: "/a",
        payload: { id: EventV2.ID.create(), type: "idle.start.A", properties: {} },
      })

      expect(order).toEqual(["native:idle.start.A", "native:server.instance.disposed", "v2:test.idle.start.c"])
    } finally {
      offEarlier?.()
      offNative?.()
      offPub?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("GlobalBus reserves EventV2 queue order before materializeFrame getters across both idle and active drains (A -> B -> C)", async () => {
    for (const mode of ["idle", "active"] as const) {
      const scope = Scope.makeUnsafe("sequential")
      let offNative: (() => void) | undefined
      let offPub: (() => void) | undefined
      try {
        const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
        const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
        const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
        const Trigger = EventV2.define({ type: `test.getter.trigger.${mode}`, schema: { n: Schema.Number } })
        const LiveC = EventV2.define({ type: `test.getter.c.${mode}`, schema: { n: Schema.Number } })

        const order: string[] = []
        const emitGetterFrameA = () => {
          let fired = false
          const payloadA: Record<string, unknown> = { id: EventV2.ID.create(), type: "getter.A", properties: {} }
          Object.defineProperty(payloadA, "trigger", {
            enumerable: true,
            get() {
              if (!fired) {
                fired = true
                GlobalBus.emit("event", {
                  directory: "/a",
                  payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/a" } },
                })
                bridged.publishSync(LiveC, { n: 1 })
              }
              return 1
            },
          })
          GlobalBus.emit("event", { directory: "/a", payload: payloadA })
        }

        offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
          order.push(`native:${String(frame.payload.type)}`)
        })
        offPub = bridged.onPublishedSync((ev) => {
          order.push(`v2:${ev.type}`)
          if (ev.type === Trigger.type) emitGetterFrameA()
        })

        if (mode === "idle") {
          emitGetterFrameA()
          expect(order).toEqual(["native:getter.A", "native:server.instance.disposed", `v2:test.getter.c.${mode}`])
        }
        if (mode === "active") {
          bridged.publishSync(Trigger, { n: 0 })
          expect(order).toEqual([
            `v2:test.getter.trigger.${mode}`,
            "native:getter.A",
            "native:server.instance.disposed",
            `v2:test.getter.c.${mode}`,
          ])
        }
      } finally {
        offNative?.()
        offPub?.()
        await Effect.runPromise(Scope.close(scope, Exit.void))
      }
    }
  })

  test("encodeDirectEventData snapshots session.tree.activity so ordinary GlobalBus mutation cannot corrupt SSE active count", async () => {
    const scope = Scope.makeUnsafe("sequential")
    let onGlobal: ((frame: GlobalEvent) => void) | undefined
    let offSync: (() => void) | undefined
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface

      const sseQueue: Array<Record<string, unknown>> = []
      offSync = bridged.onPublishedSync((ev) => {
        if (ev.type !== SessionTreeActivityEvent.Activity.type) return
        const encoded = EventV2Bridge.encodeDirectEventData(ev)
        sseQueue.push({ id: ev.id, type: ev.type, properties: encoded })
      })
      let secondObservedActive: number | undefined
      let freezeThrew = false
      onGlobal = (frame: GlobalEvent) => {
        if (frame.payload.type !== SessionTreeActivityEvent.Activity.type) return
        const props = frame.payload.properties as { active?: number } | undefined
        if (props !== undefined) {
          expect(Object.isFrozen(frame)).toBe(true)
          expect(Object.isFrozen(frame.payload)).toBe(true)
          expect(Object.isFrozen(props)).toBe(true)
          try {
            props.active = 99
          } catch {
            freezeThrew = true
          }
        }
      }
      const onSecondGlobal = (frame: GlobalEvent) => {
        if (frame.payload.type !== SessionTreeActivityEvent.Activity.type) return
        secondObservedActive = (frame.payload.properties as { readonly active?: number } | undefined)?.active
      }
      GlobalBus.on("event", onGlobal)
      GlobalBus.on("event", onSecondGlobal)

      try {
        const sid = "ses_root_snap" as typeof SessionTreeActivityEvent.Activity.data.Type["rootID"]
        bridged.publishSync(SessionTreeActivityEvent.Activity, {
          rootID: sid,
          sessionID: sid,
          active: 0,
        })

        await new Promise((r) => setTimeout(r, 15))
        expect(freezeThrew).toBe(true)
        expect(secondObservedActive).toBe(0)
        expect(sseQueue).toHaveLength(1)
        const serialized = JSON.parse(JSON.stringify(sseQueue[0])) as { properties: { active: number } }
        expect(serialized.properties.active).toBe(0)
      } finally {
        GlobalBus.off("event", onSecondGlobal)
      }
    } finally {
      if (onGlobal !== undefined) GlobalBus.off("event", onGlobal)
      offSync?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("ordinary GlobalBus listeners match SSE FIFO order when EventV2 publishSync triggers reentrant native disposal (A -> B)", async () => {
    const scope = Scope.makeUnsafe("sequential")
    let offNative: (() => void) | undefined
    let offPub: (() => void) | undefined
    let onOrd: ((frame: GlobalEvent) => void) | undefined
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const LiveA = EventV2.define({ type: "test.ord.mixed.a", schema: { n: Schema.Number } })

      const sseOrder: string[] = []
      const ordOrder: string[] = []
      let emittedB = false

      offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
        if (frame.payload.type === "server.instance.disposed") sseOrder.push("native:disposed")
      })
      offPub = bridged.onPublishedSync((ev) => {
        if (ev.type === LiveA.type) {
          sseOrder.push("v2:a")
          if (!emittedB) {
            emittedB = true
            GlobalBus.emit("event", {
              directory: "/a",
              payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/a" } },
            })
          }
        }
      })
      onOrd = (frame: GlobalEvent) => {
        if (frame.payload.type === LiveA.type) ordOrder.push("v2:a")
        if (frame.payload.type === "server.instance.disposed") ordOrder.push("native:disposed")
      }
      GlobalBus.on("event", onOrd)

      bridged.publishSync(LiveA, { n: 1 })
      await new Promise((r) => setTimeout(r, 15))

      expect(sseOrder).toEqual(["v2:a", "native:disposed"])
      expect(ordOrder).toEqual(["v2:a", "native:disposed"])
    } finally {
      if (onOrd !== undefined) GlobalBus.off("event", onOrd)
      offNative?.()
      offPub?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("ordinary GlobalBus listeners match SSE FIFO on listenSync reentrancy and queued EventV2 + native emit (A -> Y -> B)", async () => {
    const scope = Scope.makeUnsafe("sequential")
    let offNative: (() => void) | undefined
    let offPub: (() => void) | undefined
    let offListen: (() => void) | undefined
    let onOrd: ((frame: GlobalEvent) => void) | undefined
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const LiveA = EventV2.define({ type: "test.ord.listen.a", schema: { n: Schema.Number } })
      const LiveY = EventV2.define({ type: "test.ord.listen.y", schema: { n: Schema.Number } })

      const sseOrder: string[] = []
      const ordOrder: string[] = []
      let reentered = false

      offListen = bridged.listenSync((ev) => {
        if (ev.type === LiveA.type && !reentered) {
          reentered = true
          // Queue EventV2 Y first, then emit native B synchronously BEFORE A's onPublishedSync runs
          bridged.publishSync(LiveY, { n: 2 })
          GlobalBus.emit("event", {
            directory: "/listen-b",
            payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/listen-b" } },
          })
        }
      })
      offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
        if (frame.payload.type === "server.instance.disposed") sseOrder.push("native:disposed")
      })
      offPub = bridged.onPublishedSync((ev) => {
        if (ev.type === LiveA.type) sseOrder.push("v2:a")
        if (ev.type === LiveY.type) sseOrder.push("v2:y")
      })
      onOrd = (frame: GlobalEvent) => {
        if (frame.payload.type === LiveA.type) ordOrder.push("v2:a")
        if (frame.payload.type === LiveY.type) ordOrder.push("v2:y")
        if (frame.payload.type === "server.instance.disposed") ordOrder.push("native:disposed")
      }
      GlobalBus.on("event", onOrd)

      bridged.publishSync(LiveA, { n: 1 })
      await new Promise((r) => setTimeout(r, 15))

      expect(sseOrder).toEqual(["v2:a", "v2:y", "native:disposed"])
      expect(ordOrder).toEqual(["v2:a", "v2:y", "native:disposed"])

      // Also verify with ZERO SSE subscribers (no onNativeEvent listener registered)
      offNative()
      offNative = undefined
      ordOrder.length = 0
      reentered = false
      bridged.publishSync(LiveA, { n: 3 })
      await new Promise((r) => setTimeout(r, 15))
      expect(ordOrder).toEqual(["v2:a", "v2:y", "native:disposed"])
    } finally {
      if (onOrd !== undefined) GlobalBus.off("event", onOrd)
      offListen?.()
      offNative?.()
      offPub?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("bridged EventV2 frames carry originating domain token for cross-domain GlobalBus consumers", async () => {
    const scopeA = Scope.makeUnsafe("sequential")
    const scopeB = Scope.makeUnsafe("sequential")
    let onOrd: ((frame: GlobalEvent) => void) | undefined
    try {
      const layerA = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const layerB = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctxA = await Effect.runPromise(Layer.buildWithScope(layerA, scopeA))
      const ctxB = await Effect.runPromise(Layer.buildWithScope(layerB, scopeB))
      const bridgedA = ctxA.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const bridgedB = ctxB.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const tokenA = EventV2.domainTokenOf(bridgedA)
      const tokenB = EventV2.domainTokenOf(bridgedB)
      const LiveDomain = EventV2.define({ type: "test.ord.domain.tag", schema: { host: Schema.String } })

      const seen: Array<{ readonly host: string; readonly domain: string | symbol | undefined }> = []
      onOrd = (frame: GlobalEvent) => {
        if (frame.payload.type === LiveDomain.type) {
          const props = (frame.payload as { properties?: { host?: string } }).properties
          seen.push({ host: props?.host ?? "", domain: EventV2Bridge.frameDomainOf(frame) })
        }
      }
      GlobalBus.on("event", onOrd)

      bridgedA.publishSync(LiveDomain, { host: "A" })
      bridgedB.publishSync(LiveDomain, { host: "B" })
      await new Promise((r) => setTimeout(r, 15))

      expect(seen).toEqual([
        { host: "A", domain: tokenA },
        { host: "B", domain: tokenB },
      ])
      expect(tokenA).not.toBe(tokenB)
    } finally {
      if (onOrd !== undefined) GlobalBus.off("event", onOrd)
      await Effect.runPromise(Scope.close(scopeA, Exit.void))
      await Effect.runPromise(Scope.close(scopeB, Exit.void))
    }
  })

  test("two independent DB domains preserve A -> B -> C across D1 SSE and ordinary GlobalBus on getter reentrancy", async () => {
    const scope1 = Scope.makeUnsafe("sequential")
    const scope2 = Scope.makeUnsafe("sequential")
    let offNative1: (() => void) | undefined
    let offNative2: (() => void) | undefined
    let offPub1: (() => void) | undefined
    let onOrd: ((frame: GlobalEvent) => void) | undefined
    try {
      const layer1 = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const layer2 = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx1 = await Effect.runPromise(Layer.buildWithScope(layer1, scope1))
      const ctx2 = await Effect.runPromise(Layer.buildWithScope(layer2, scope2))
      const d1 = ctx1.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const d2 = ctx2.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const token1 = EventV2.domainTokenOf(d1)
      const LiveC = EventV2.define({ type: "test.ord.two-domain.c", schema: { seq: Schema.Number } })

      const d1Sse: string[] = []
      const d2Sse: string[] = []
      const ord: string[] = []

      offNative1 = EventV2Bridge.onNativeEvent(d1, (frame) => {
        if (frame.payload.type === "server.instance.disposed") {
          d1Sse.push((frame.payload.properties as { directory: string }).directory)
        }
      })
      offNative2 = EventV2Bridge.onNativeEvent(d2, (frame) => {
        if (frame.payload.type === "server.instance.disposed") {
          d2Sse.push((frame.payload.properties as { directory: string }).directory)
        }
      })
      offPub1 = d1.onPublishedSync((ev) => {
        if (ev.type === LiveC.type) d1Sse.push(`c:${(ev.data as { seq: number }).seq}`)
      })
      onOrd = (frame: GlobalEvent) => {
        if (frame.payload.type === "server.instance.disposed") {
          ord.push((frame.payload.properties as { directory: string }).directory)
        }
        if (frame.payload.type === LiveC.type) {
          ord.push(`c:${(frame.payload.properties as { seq: number }).seq}`)
        }
      }
      GlobalBus.on("event", onOrd)

      // 1) Untagged native A whose getter emits untagged native B then EventV2 C on D1
      let fired1 = false
      const payload1 = { id: EventV2.ID.create(), type: "server.instance.disposed" as const, properties: { directory: "/a1" } }
      Object.defineProperty(payload1.properties, "directory", {
        enumerable: true,
        get() {
          if (!fired1) {
            fired1 = true
            GlobalBus.emit("event", {
              directory: "/b1",
              payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/b1" } },
            })
            d1.publishSync(LiveC, { seq: 1 })
          }
          return "/a1"
        },
      })
      GlobalBus.emit("event", { directory: "/a1", payload: payload1 })
      await new Promise((r) => setTimeout(r, 15))

      expect(d1Sse).toEqual(["/a1", "/b1", "c:1"])
      expect(ord).toEqual(["/a1", "/b1", "c:1"])
      expect(d2Sse).toEqual(["/a1", "/b1"])

      // 2) D1-tagged native A whose getter emits D1-tagged native B then EventV2 C on D1 (D2 must never see A or B)
      d1Sse.length = 0
      d2Sse.length = 0
      ord.length = 0
      let fired2 = false
      const payload2 = { id: EventV2.ID.create(), type: "server.instance.disposed" as const, properties: { directory: "/a2" } }
      Object.defineProperty(payload2.properties, "directory", {
        enumerable: true,
        get() {
          if (!fired2) {
            fired2 = true
            GlobalBus.emit(
              "event",
              EventV2Bridge.tagFrameDomain(
                {
                  directory: "/b2",
                  payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/b2" } },
                },
                token1,
              ),
            )
            d1.publishSync(LiveC, { seq: 2 })
          }
          return "/a2"
        },
      })
      GlobalBus.emit("event", EventV2Bridge.tagFrameDomain({ directory: "/a2", payload: payload2 }, token1))
      await new Promise((r) => setTimeout(r, 15))

      expect(d1Sse).toEqual(["/a2", "/b2", "c:2"])
      expect(ord).toEqual(["/a2", "/b2", "c:2"])
      expect(d2Sse).toEqual([])
    } finally {
      if (onOrd !== undefined) GlobalBus.off("event", onOrd)
      offNative1?.()
      offNative2?.()
      offPub1?.()
      await Effect.runPromise(Scope.close(scope1, Exit.void))
      await Effect.runPromise(Scope.close(scope2, Exit.void))
    }
  })

  test("two independent DB domains preserve inverse A -> C -> B order across both registration orders", async () => {
    for (const registerFirst of ["d1", "d2"] as const) {
      const scope1 = Scope.makeUnsafe("sequential")
      const scope2 = Scope.makeUnsafe("sequential")
      let offNative1: (() => void) | undefined
      let offNative2: (() => void) | undefined
      let offPub2: (() => void) | undefined
      let onOrd: ((frame: GlobalEvent) => void) | undefined
      try {
        const layer1 = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
        const layer2 = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
        const ctx1 = await Effect.runPromise(Layer.buildWithScope(layer1, scope1))
        const ctx2 = await Effect.runPromise(Layer.buildWithScope(layer2, scope2))
        const d1 = ctx1.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
        const d2 = ctx2.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
        const LiveC = EventV2.define({ type: `test.ord.two-domain.inv.${registerFirst}`, schema: { seq: Schema.Number } })

        const d1Sse: string[] = []
        const d2Sse: string[] = []
        const ord: string[] = []

        const reg1 = () => {
          offNative1 = EventV2Bridge.onNativeEvent(d1, (frame) => {
            if (frame.payload.type === "server.instance.disposed") {
              d1Sse.push((frame.payload.properties as { directory: string }).directory)
            }
          })
        }
        const reg2 = () => {
          offNative2 = EventV2Bridge.onNativeEvent(d2, (frame) => {
            if (frame.payload.type === "server.instance.disposed") {
              d2Sse.push((frame.payload.properties as { directory: string }).directory)
            }
          })
        }
        if (registerFirst === "d1") {
          reg1()
          reg2()
        }
        if (registerFirst === "d2") {
          reg2()
          reg1()
        }
        offPub2 = d2.onPublishedSync((ev) => {
          if (ev.type === LiveC.type) d2Sse.push(`c:${(ev.data as { seq: number }).seq}`)
        })
        onOrd = (frame: GlobalEvent) => {
          if (frame.payload.type === "server.instance.disposed") {
            ord.push((frame.payload.properties as { directory: string }).directory)
          }
          if (frame.payload.type === LiveC.type) {
            ord.push(`c:${(frame.payload.properties as { seq: number }).seq}`)
          }
        }
        GlobalBus.on("event", onOrd)

        // Native A's getter publishes EventV2 C on D2 FIRST, then emits untagged native B
        let fired = false
        const payload = { id: EventV2.ID.create(), type: "server.instance.disposed" as const, properties: { directory: "/a" } }
        Object.defineProperty(payload.properties, "directory", {
          enumerable: true,
          get() {
            if (!fired) {
              fired = true
              d2.publishSync(LiveC, { seq: 1 })
              GlobalBus.emit("event", {
                directory: "/b",
                payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/b" } },
              })
            }
            return "/a"
          },
        })
        GlobalBus.emit("event", { directory: "/a", payload })
        await new Promise((r) => setTimeout(r, 15))

        expect(d1Sse).toEqual(["/a", "/b"])
        expect(d2Sse).toEqual(["/a", "c:1", "/b"])
        expect(ord).toEqual(["/a", "c:1", "/b"])
      } finally {
        if (onOrd !== undefined) GlobalBus.off("event", onOrd)
        offNative1?.()
        offNative2?.()
        offPub2?.()
        await Effect.runPromise(Scope.close(scope1, Exit.void))
        await Effect.runPromise(Scope.close(scope2, Exit.void))
      }
    }
  })

  test("reentrant onAdmittedSync and external onReserve callbacks preserve exact [A, B] FIFO across SSE and ordinary GlobalBus", async () => {
    const scope = Scope.makeUnsafe("sequential")
    let offExtAdmit: (() => void) | undefined
    let offExtReserve: (() => void) | undefined
    let offNative: (() => void) | undefined
    let offPub: (() => void) | undefined
    let onOrd: ((frame: GlobalEvent) => void) | undefined
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const LiveA = EventV2.define({ type: "test.ord.reentrant.admit.a", schema: { n: Schema.Number } })
      const LiveB = EventV2.define({ type: "test.ord.reentrant.admit.b", schema: { n: Schema.Number } })

      const sse: string[] = []
      const ord: string[] = []

      // 1) Reentrant external onAdmittedSync callback publishing B during A's admission
      let triggeredAdmit = false
      offExtAdmit = bridged.onAdmittedSync?.((ev) => {
        if (ev.type === LiveA.type && !triggeredAdmit) {
          triggeredAdmit = true
          bridged.publishSync(LiveB, { n: 2 })
        }
      })
      offPub = bridged.onPublishedSync((ev) => {
        if (ev.type === LiveA.type) sse.push("v2:a")
        if (ev.type === LiveB.type) sse.push("v2:b")
      })
      onOrd = (frame: GlobalEvent) => {
        if (frame.payload.type === LiveA.type) ord.push("v2:a")
        if (frame.payload.type === LiveB.type) ord.push("v2:b")
        if (frame.payload.type === "server.instance.disposed") ord.push("native:a")
      }
      GlobalBus.on("event", onOrd)

      bridged.publishSync(LiveA, { n: 1 })
      await new Promise((r) => setTimeout(r, 15))
      expect(sse).toEqual(["v2:a", "v2:b"])
      expect(ord).toEqual(["v2:a", "v2:b"])

      // 2) External non-priority onReserve registered BEFORE EventV2Bridge.onNativeEvent publishing B during native A
      sse.length = 0
      ord.length = 0
      let triggeredReserve = false
      offExtReserve = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => {
          if (!triggeredReserve) {
            triggeredReserve = true
            bridged.publishSync(LiveB, { n: 3 })
          }
          return () => false
        },
      )
      offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
        if (frame.payload.type === "server.instance.disposed") sse.push("native:a")
      })

      GlobalBus.emit("event", {
        directory: "/ext-reserve",
        payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/ext-reserve" } },
      })
      await new Promise((r) => setTimeout(r, 15))
      expect(sse).toEqual(["native:a", "v2:b"])
      expect(ord).toEqual(["native:a", "v2:b"])
    } finally {
      if (onOrd !== undefined) GlobalBus.off("event", onOrd)
      offExtAdmit?.()
      offExtReserve?.()
      offNative?.()
      offPub?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("dedicated internal bridge phase precedes earlier-registered priority onAdmittedSync and priority onReserve callbacks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "event-ord-bridge-phase-"))
    const dbPath = path.join(tmpDir, "shared.db")
    const scopeA = Scope.makeUnsafe("sequential")
    const scopeB = Scope.makeUnsafe("sequential")
    let offExtPriorityAdmit: (() => void) | undefined
    let offExtPriorityReserve: (() => void) | undefined
    let offNative: (() => void) | undefined
    let offPub: (() => void) | undefined
    let onOrd: ((frame: GlobalEvent) => void) | undefined
    try {
      // Build raw EventV2 on shared DB FIRST and register an external { priority: true } onAdmittedSync
      // BEFORE EventV2Bridge builds and registers its internal bridge admission hook on the same domain.
      const rawLayer = LayerNode.compile(EventV2.node, [[Database.node, Database.layerFromPath(dbPath)]])
      const ctxRaw = await Effect.runPromise(Layer.buildWithScope(rawLayer, scopeA))
      const rawEvents = ctxRaw.mapUnsafe.get(EventV2.Service.key) as EventV2.Interface

      const LiveA = EventV2.define({ type: "test.ord.priority.phase.a", schema: { n: Schema.Number } })
      const LiveB = EventV2.define({ type: "test.ord.priority.phase.b", schema: { n: Schema.Number } })

      const sse: string[] = []
      const ord: string[] = []

      let triggeredAdmit = false
      offExtPriorityAdmit = rawEvents.onAdmittedSync?.(
        (ev) => {
          if (ev.type === LiveA.type && !triggeredAdmit) {
            triggeredAdmit = true
            rawEvents.publishSync(LiveB, { n: 2 })
          }
        },
        { priority: true },
      )

      // Now build EventV2Bridge AFTER the external priority callback was already registered!
      const bridgeLayer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(dbPath)]])
      const ctxBridge = await Effect.runPromise(Layer.buildWithScope(bridgeLayer, scopeB))
      const bridged = ctxBridge.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface

      offPub = bridged.onPublishedSync((ev) => {
        if (ev.type === LiveA.type) sse.push("v2:a")
        if (ev.type === LiveB.type) sse.push("v2:b")
      })
      onOrd = (frame: GlobalEvent) => {
        if (frame.payload.type === LiveA.type) ord.push("v2:a")
        if (frame.payload.type === LiveB.type) ord.push("v2:b")
        if (frame.payload.type === "server.instance.disposed") ord.push("native:a")
      }
      GlobalBus.on("event", onOrd)

      bridged.publishSync(LiveA, { n: 1 })
      await new Promise((r) => setTimeout(r, 15))
      expect(sse).toEqual(["v2:a", "v2:b"])
      expect(ord).toEqual(["v2:a", "v2:b"])

      // External { priority: true } onReserve registered BEFORE EventV2Bridge.onNativeEvent
      sse.length = 0
      ord.length = 0
      let triggeredReserve = false
      offExtPriorityReserve = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => {
          if (!triggeredReserve) {
            triggeredReserve = true
            bridged.publishSync(LiveB, { n: 3 })
          }
          return () => false
        },
        { priority: true },
      )
      offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
        if (frame.payload.type === "server.instance.disposed") sse.push("native:a")
      })

      GlobalBus.emit("event", {
        directory: "/ext-priority-reserve",
        payload: {
          id: EventV2.ID.create(),
          type: "server.instance.disposed",
          properties: { directory: "/ext-priority-reserve" },
        },
      })
      await new Promise((r) => setTimeout(r, 15))
      expect(sse).toEqual(["native:a", "v2:b"])
      expect(ord).toEqual(["native:a", "v2:b"])
    } finally {
      if (onOrd !== undefined) GlobalBus.off("event", onOrd)
      offExtPriorityAdmit?.()
      offExtPriorityReserve?.()
      offNative?.()
      offPub?.()
      await Effect.runPromise(Scope.close(scopeB, Exit.void))
      await Effect.runPromise(Scope.close(scopeA, Exit.void))
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("late native bridge registration inside reentrant onReserve never receives earlier native frame out of order", async () => {
    const scope1 = Scope.makeUnsafe("sequential")
    const scope2 = Scope.makeUnsafe("sequential")
    let offNative1: (() => void) | undefined
    let offNative2: (() => void) | undefined
    let offExtReserve: (() => void) | undefined
    let onOrd: ((frame: GlobalEvent) => void) | undefined
    try {
      const layer1 = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const layer2 = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx1 = await Effect.runPromise(Layer.buildWithScope(layer1, scope1))
      const ctx2 = await Effect.runPromise(Layer.buildWithScope(layer2, scope2))
      const d1 = ctx1.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const d2 = ctx2.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface

      const d1Frames: string[] = []
      const d2Frames: string[] = []
      const ordFrames: string[] = []

      offNative1 = EventV2Bridge.onNativeEvent(d1, (frame) => {
        if (frame.payload.type === "server.instance.disposed") d1Frames.push(frame.directory ?? "")
      })
      onOrd = (frame: GlobalEvent) => {
        if (frame.payload.type === "server.instance.disposed") ordFrames.push(frame.directory ?? "")
      }
      GlobalBus.on("event", onOrd)

      let triggered = false
      offExtReserve = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => {
          if (!triggered) {
            triggered = true
            // Register D2's first native subscription mid-reservation for A, then emit B synchronously
            offNative2 = EventV2Bridge.onNativeEvent(d2, (frame) => {
              if (frame.payload.type === "server.instance.disposed") d2Frames.push(frame.directory ?? "")
            })
            GlobalBus.emit("event", {
              directory: "/late-reg-b",
              payload: {
                id: EventV2.ID.create(),
                type: "server.instance.disposed",
                properties: { directory: "/late-reg-b" },
              },
            })
          }
          return () => false
        },
      )

      GlobalBus.emit("event", {
        directory: "/late-reg-a",
        payload: {
          id: EventV2.ID.create(),
          type: "server.instance.disposed",
          properties: { directory: "/late-reg-a" },
        },
      })
      await new Promise((r) => setTimeout(r, 15))

      expect(d1Frames).toEqual(["/late-reg-a", "/late-reg-b"])
      expect(ordFrames).toEqual(["/late-reg-a", "/late-reg-b"])
      // D2 subscribed strictly after A entered emit(), so it must observe only B — never [B, A].
      expect(d2Frames).toEqual(["/late-reg-b"])
    } finally {
      if (onOrd !== undefined) GlobalBus.off("event", onOrd)
      offExtReserve?.()
      offNative2?.()
      offNative1?.()
      await Effect.runPromise(Scope.close(scope2, Exit.void))
      await Effect.runPromise(Scope.close(scope1, Exit.void))
    }
  })

  test("GlobalBus enforces phase-ordered fallback delivery, live unsubscription during onReserve, and strict FIFO on reentrant system emit", () => {
    const log: string[] = []
    let offDefault: (() => void) | undefined
    let offPriority: (() => void) | undefined
    let offBridge: (() => void) | undefined
    let offAdmitCheck: (() => void) | undefined
    let offUnsubTarget: (() => void) | undefined
    let offUnsubCaller: (() => void) | undefined
    try {
      // 1) Phase ordering on fallback fn + strict FIFO during reentrant system emit (no double onAdmit, no B before A)
      let emittedB = false
      offDefault = GlobalBus.onSystemEvent((frame) => {
        if (frame.directory !== "/phase-a" && frame.directory !== "/phase-b") return
        log.push(`default:${frame.directory}`)
      })
      offPriority = GlobalBus.onSystemEvent(
        (frame) => {
          if (frame.directory !== "/phase-a" && frame.directory !== "/phase-b") return
          log.push(`priority:${frame.directory}`)
          if (frame.directory === "/phase-a" && !emittedB) {
            emittedB = true
            GlobalBus.emit("event", {
              directory: "/phase-b",
              payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/phase-b" } },
            })
          }
        },
        undefined,
        undefined,
        { priority: true },
      )
      offBridge = GlobalBus.onBridgeSystemEvent((frame) => {
        if (frame.directory !== "/phase-a" && frame.directory !== "/phase-b") return
        log.push(`bridge:${frame.directory}`)
      })
      offAdmitCheck = GlobalBus.onSystemEvent(
        (frame) => {
          if (frame.directory !== "/phase-a" && frame.directory !== "/phase-b") return
          log.push(`admit-fn:${frame.directory}`)
        },
        (frame) => {
          if (frame.directory !== "/phase-a" && frame.directory !== "/phase-b") return false
          log.push(`admit-check:${frame.directory}`)
          return frame.directory === "/phase-b"
        },
      )

      GlobalBus.emit("event", {
        directory: "/phase-a",
        payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/phase-a" } },
      })

      expect(log).toEqual([
        "admit-check:/phase-a",
        "bridge:/phase-a",
        "priority:/phase-a",
        "default:/phase-a",
        "admit-fn:/phase-a",
        "admit-check:/phase-b",
        "bridge:/phase-b",
        "priority:/phase-b",
        "default:/phase-b",
      ])

      // 2) Earlier-phase onReserve unsubscribing a later-phase listener skips the unsubscribed listener's onReserve
      let unsubReserveCalled = false
      offUnsubTarget = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => {
          unsubReserveCalled = true
          return () => false
        },
      )
      offUnsubCaller = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => {
          offUnsubTarget?.()
          return () => false
        },
        { priority: true },
      )
      GlobalBus.emit("event", {
        directory: "/unsub-reserve",
        payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/unsub-reserve" } },
      })
      expect(unsubReserveCalled).toBe(false)
    } finally {
      offDefault?.()
      offPriority?.()
      offBridge?.()
      offAdmitCheck?.()
      offUnsubTarget?.()
      offUnsubCaller?.()
    }
  })

  test("GlobalBus drains reservation completions in strict FIFO, handles unsubscribed/throwing materialization, and snapshots EventV2Bridge native listeners at reservation time", async () => {
    const scope = Scope.makeUnsafe("sequential")
    const order: string[] = []
    let emittedB = false
    let unsubscribedFrame: GlobalEvent | undefined = { directory: "/sentinel", payload: { type: "sentinel" } }
    let throwCompletionFrame: GlobalEvent | undefined = { directory: "/sentinel", payload: { type: "sentinel" } }
    const lateSubReceived: string[] = []
    const existingSubReceived: string[] = []

    let offFifo: (() => void) | undefined
    let offUnsubbed: (() => void) | undefined
    let offUnsubTrigger: (() => void) | undefined
    let offNativeExisting: (() => void) | undefined
    let offNativeLate: (() => void) | undefined
    let offLateRegTrigger: (() => void) | undefined

    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const events = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const token = EventV2.domainTokenOf(events)

      // 1) Reentrant emit(B) inside onReserve(A) completes reservations strictly A -> B (never B -> A)
      offFifo = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => {
          if (!emittedB) {
            emittedB = true
            GlobalBus.emit("event", {
              directory: "/reserve-fifo-b",
              payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/reserve-fifo-b" } },
            })
          }
          return (frame) => {
            if (frame?.directory === "/reserve-fifo-a" || frame?.directory === "/reserve-fifo-b") {
              order.push(frame.directory)
            }
            return true
          }
        },
      )
      GlobalBus.emit("event", {
        directory: "/reserve-fifo-a",
        payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/reserve-fifo-a" } },
      })
      expect(order).toEqual(["/reserve-fifo-a", "/reserve-fifo-b"])
      offFifo()
      offFifo = undefined

      // 2) Later onReserve unsubscribing an earlier reserved listener resolves it with undefined (never frame)
      offUnsubbed = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => (frame) => {
          unsubscribedFrame = frame
          return true
        },
        { priority: true },
      )
      offUnsubTrigger = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => {
          offUnsubbed?.()
          return () => false
        },
      )
      GlobalBus.emit("event", {
        directory: "/unsub-after-reserve",
        payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/unsub-after-reserve" } },
      })
      expect(unsubscribedFrame).toBeUndefined()
      offUnsubTrigger()
      offUnsubTrigger = undefined

      // 3) Throwing materializeFrame releases reservations with undefined and still drains reentrant B
      const drainAfterThrow: string[] = []
      offFifo = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => (frame) => {
          if (frame === undefined) {
            throwCompletionFrame = undefined
            return true
          }
          if (frame.directory === "/after-throw-b") drainAfterThrow.push(frame.directory)
          return true
        },
      )
      const throwingFrame: GlobalEvent = {
        directory: "/throw-a",
        get payload() {
          GlobalBus.emit("event", {
            directory: "/after-throw-b",
            payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/after-throw-b" } },
          })
          throw new Error("getter boom")
        },
      }
      GlobalBus.emit("event", throwingFrame)
      expect(throwCompletionFrame).toBeUndefined()
      expect(drainAfterThrow).toEqual(["/after-throw-b"])
      offFifo()
      offFifo = undefined

      // 4) Late same-domain EventV2Bridge.onNativeEvent subscriber joined during A's onReserve does NOT receive A
      offNativeExisting = EventV2Bridge.onNativeEvent(events, (frame) => {
        if (frame.directory === "/native-snap-a" || frame.directory === "/native-snap-b") {
          existingSubReceived.push(frame.directory)
        }
      })
      offLateRegTrigger = GlobalBus.onSystemEvent(
        () => {},
        undefined,
        () => {
          if (offNativeLate === undefined) {
            offNativeLate = EventV2Bridge.onNativeEvent(events, (frame) => {
              if (frame.directory === "/native-snap-a" || frame.directory === "/native-snap-b") {
                lateSubReceived.push(frame.directory)
              }
            })
          }
          return () => false
        },
      )
      GlobalBus.emit(
        "event",
        tagFrameDomain(
          {
            directory: "/native-snap-a",
            payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/native-snap-a" } },
          },
          token,
        ),
      )
      GlobalBus.emit(
        "event",
        tagFrameDomain(
          {
            directory: "/native-snap-b",
            payload: { id: EventV2.ID.create(), type: "server.instance.disposed", properties: { directory: "/native-snap-b" } },
          },
          token,
        ),
      )
      expect(existingSubReceived).toEqual(["/native-snap-a", "/native-snap-b"])
      expect(lateSubReceived).toEqual(["/native-snap-b"])
    } finally {
      offFifo?.()
      offUnsubbed?.()
      offUnsubTrigger?.()
      offLateRegTrigger?.()
      offNativeLate?.()
      offNativeExisting?.()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("throwing listenLocalSync subscriber after reentrant publishSync does not stall independent domain GlobalBus delivery", async () => {
    const scope1 = Scope.makeUnsafe("sequential")
    const scope2 = Scope.makeUnsafe("sequential")
    let offThrowing: (() => void) | undefined
    let offHealthy: (() => void) | undefined
    let onOrd: ((frame: GlobalEvent) => void) | undefined
    try {
      const layer1 = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const layer2 = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx1 = await Effect.runPromise(Layer.buildWithScope(layer1, scope1))
      const ctx2 = await Effect.runPromise(Layer.buildWithScope(layer2, scope2))
      const d1 = ctx1.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const d2 = ctx2.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface

      const healthyReceived: string[] = []
      const ordReceived: string[] = []
      onOrd = (frame: GlobalEvent) => {
        if (frame.payload.type === SessionTreeActivityEvent.Activity.type) {
          const props = frame.payload.properties as { readonly rootID?: string }
          if (typeof props.rootID === "string") ordReceived.push(props.rootID)
        }
      }
      GlobalBus.on("event", onOrd)

      const idA = SessionID.make("ses_throw_iso_A")
      const idB = SessionID.make("ses_throw_iso_B")
      const idC = SessionID.make("ses_throw_iso_C")
      let publishedB = false
      offThrowing = d1.listenLocalSync?.((event) => {
        if (!publishedB && event.type === SessionTreeActivityEvent.Activity.type) {
          publishedB = true
          d1.publishSync(SessionTreeActivityEvent.Activity, {
            rootID: idB,
            sessionID: idB,
            active: 0,
          })
          throw new Error("local sync subscriber boom")
        }
      })
      offHealthy = d1.listenLocalSync?.((event) => {
        if (event.type === SessionTreeActivityEvent.Activity.type) {
          const data = event.data as { readonly rootID?: string }
          if (typeof data.rootID === "string") healthyReceived.push(data.rootID)
        }
      })

      d1.publishSync(SessionTreeActivityEvent.Activity, {
        rootID: idA,
        sessionID: idA,
        active: 1,
      })
      d2.publishSync(SessionTreeActivityEvent.Activity, {
        rootID: idC,
        sessionID: idC,
        active: 1,
      })
      await new Promise((r) => setTimeout(r, 15))

      expect(healthyReceived).toEqual([idA, idB])
      expect(ordReceived).toEqual([idA, idB, idC])
    } finally {
      if (onOrd !== undefined) GlobalBus.off("event", onOrd)
      offHealthy?.()
      offThrowing?.()
      await Effect.runPromise(Scope.close(scope2, Exit.void))
      await Effect.runPromise(Scope.close(scope1, Exit.void))
    }
  })

  test("/event SSE requires exact workspace match for permission and question events while delivering shared directory lifecycle events", async () => {
    const scope = await Effect.runPromise(Scope.make("parallel"))
    const dir = "/app-scoped-sse"
    const wsA = WorkspaceV2.ID.make("wrk_scoped_sse_a")
    const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
    const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
    const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface

    const makeEventWeb = (ws: WorkspaceV2.ID | undefined) => {
      const eventLayer = HttpApiBuilder.layer(EventApi).pipe(
        Layer.provide(eventHandlers),
        Layer.provide(
          Layer.succeed(
            InstanceContextMiddleware,
            InstanceContextMiddleware.of((eff) =>
              eff.pipe(
                Effect.provideService(InstanceRef, { directory: dir, worktree: dir, project: { id: "p" } } as never),
                (inner) => provideWorkspace(ws, inner),
              ),
            ),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            WorkspaceRoutingMiddleware,
            WorkspaceRoutingMiddleware.of((eff) =>
              eff.pipe(
                Effect.provideService(
                  WorkspaceRouteContext,
                  WorkspaceRouteContext.of({ directory: dir, ...(ws !== undefined ? { workspaceID: ws } : {}) }),
                ),
              ),
            ),
          ),
        ),
        Layer.provide(Layer.succeed(Authorization, Authorization.of((eff) => eff))),
        HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
        Layer.provide(HttpServer.layerServices),
        Layer.provide(NodeServices.layer),
        Layer.provide(Layer.succeed(EventV2Bridge.Service, bridged)),
        Layer.provide(Layer.mock(Session.Service)({})),
        Layer.provide(Layer.mock(Workspace.Service)({})),
        Layer.provide(Socket.layerWebSocketConstructorGlobal),
      )
      return HttpRouter.toWebHandler(eventLayer, { disableLogger: true })
    }

    const readEvents = async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      expectedCount: number,
    ): Promise<Array<{ readonly type?: string; readonly properties?: Record<string, unknown> }>> => {
      const decoder = new TextDecoder()
      let buf = ""
      const out: Array<{ readonly type?: string; readonly properties?: Record<string, unknown> }> = []
      while (out.length < expectedCount) {
        const chunk = await reader.read()
        if (chunk.done) break
        buf += decoder.decode(chunk.value, { stream: true })
        const parts = buf.split("\n\n")
        buf = parts.pop() ?? ""
        for (const frame of parts) {
          const line = frame.split("\n").find((l) => l.startsWith("data:"))
          if (!line) continue
          out.push(JSON.parse(line.slice(5).trim()) as { readonly type?: string; readonly properties?: Record<string, unknown> })
        }
      }
      return out
    }

    const wsWeb = makeEventWeb(wsA)
    const dirWeb = makeEventWeb(undefined)
    const acWs = new AbortController()
    const acDir = new AbortController()
    try {
      const wsRes = await wsWeb.handler(new Request("http://localhost/event", { signal: acWs.signal }))
      const dirRes = await dirWeb.handler(new Request("http://localhost/event", { signal: acDir.signal }))
      const wsReader = wsRes.body!.getReader()
      const dirReader = dirRes.body!.getReader()

      // Consume initial server.connected on both streams
      expect((await readEvents(wsReader, 1))[0]?.type).toBe("server.connected")
      expect((await readEvents(dirReader, 1))[0]?.type).toBe("server.connected")

      const sid = SessionID.make("ses_scoped_sse")
      const permDir = PermissionV1.ID.make("per_dir_only")
      const permWsA = PermissionV1.ID.make("per_ws_a")
      const queDir = QuestionV1.ID.make("que_dir_only")

      // 1. Directory-scoped permission.asked & question.asked (workspaceID: undefined)
      await Effect.runPromise(
        bridged
          .publish(PermissionV1.Event.Asked, {
            id: permDir,
            sessionID: sid,
            permission: "bash",
            patterns: ["echo dir"],
            metadata: {},
            always: [],
          })
          .pipe(
            Effect.andThen(
              bridged.publish(QuestionV1.Event.Asked, {
                id: queDir,
                sessionID: sid,
                questions: [{ question: "dir?", header: "dir", options: [] }],
              }),
            ),
            Effect.provideService(InstanceRef, { directory: dir, worktree: dir, project: { id: "p" } } as never),
            (eff) => provideWorkspace(undefined, eff),
          ),
      )

      // 2. Workspace-A permission.asked (workspaceID: wsA)
      await Effect.runPromise(
        bridged
          .publish(PermissionV1.Event.Asked, {
            id: permWsA,
            sessionID: sid,
            permission: "bash",
            patterns: ["echo wsa"],
            metadata: {},
            always: [],
          })
          .pipe(
            Effect.provideService(InstanceRef, { directory: dir, worktree: dir, project: { id: "p" } } as never),
            (eff) => provideWorkspace(wsA, eff),
          ),
      )

      // 3. Directory-wide shared lifecycle event (workspaceID: undefined) -> delivered to BOTH streams
      await Effect.runPromise(
        bridged
          .publish(SessionStatus.Event.Status, {
            sessionID: sid,
            status: { type: "idle" },
          })
          .pipe(
            Effect.provideService(InstanceRef, { directory: dir, worktree: dir, project: { id: "p" } } as never),
            (eff) => provideWorkspace(undefined, eff),
          ),
      )

      const wsEvents = await readEvents(wsReader, 2)
      const dirEvents = await readEvents(dirReader, 3)

      expect(wsEvents.map((e) => `${e.type}:${String(e.properties?.id ?? "")}`)).toEqual([
        `permission.asked:${permWsA}`,
        "session.status:",
      ])
      expect(dirEvents.map((e) => `${e.type}:${String(e.properties?.id ?? "")}`)).toEqual([
        `permission.asked:${permDir}`,
        `question.asked:${queDir}`,
        "session.status:",
      ])

      acWs.abort()
      acDir.abort()
      wsReader.releaseLock()
      dirReader.releaseLock()
    } finally {
      acWs.abort()
      acDir.abort()
      await wsWeb.dispose()
      await dirWeb.dispose()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("Workspace.waitForSync bounds slow initial DB read plus event wait under a single deadline", async () => {
    const scope = await Effect.runPromise(Scope.make("parallel"))
    try {
      const realDbCtx = await Effect.runPromise(Layer.buildWithScope(Database.layerFromPath(":memory:"), scope))
      const realDb = realDbCtx.mapUnsafe.get(Database.Service.key) as Database.Interface
      const slowDb: Database.Interface = {
        ...realDb,
        db: Object.assign(Object.create(Object.getPrototypeOf(realDb.db)), realDb.db, {
          select: () => ({
            from: () => ({
              where: () => ({
                all: () => Effect.sleep("70 millis").pipe(Effect.as([])),
              }),
            }),
          }),
        }),
      }

      const wsLayer = LayerNode.compile(Workspace.node, [
        [Database.node, Layer.succeed(Database.Service, slowDb)],
      ])
      const ctx = await Effect.runPromise(Layer.buildWithScope(wsLayer, scope))
      const workspace = ctx.mapUnsafe.get(Workspace.Service.key) as Workspace.Interface
      const sid = SessionID.make("ses_slow_sync_fence")
      const wsID = WorkspaceV2.ID.make("wrk_slow_sync_fence")

      // 70ms initial DB read must be bounded by the 25ms total waitForSync deadline!
      const t0 = performance.now()
      const exit = await Effect.runPromise(Effect.exit(workspace.waitForSync(wsID, { [sid]: 1 }, undefined, 25)))
      const elapsed = performance.now() - t0
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("WorkspaceSyncTimeoutError")
      expect(elapsed).toBeLessThan(65)
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("GlobalBus delivers identical frozen closed-schema disposal snapshots to SSE/system and ordinary listeners even across nested emits and post-emit mutation", () => {
    const dirA = "/tmp/gb-disposal-snapshot-a"
    const dirB = "/tmp/gb-disposal-snapshot-b"
    const domain = Symbol("gb-disposal-domain")
    const systemSeen: Array<GlobalEvent> = []
    const ordinarySeen: Array<GlobalEvent> = []

    const offSystem = GlobalBus.onSystemEvent((ev) => {
      if (ev.payload?.type === "server.instance.disposed") systemSeen.push(ev)
    })
    const onOrdinary = (ev: GlobalEvent) => {
      if (ev.payload?.type === "trigger-nested") {
        const mutableFrame = tagFrameDomain(
          {
            directory: dirA,
            payload: {
              type: "server.instance.disposed",
              properties: { directory: dirA, extraField: "strip-me" },
              extraTop: "strip-me",
            },
          },
          domain,
        )
        GlobalBus.emit("event", mutableFrame)
        // Mutate the caller's object immediately after nested emit() returns while ordinary delivery is deferred
        mutableFrame.directory = dirB
        mutableFrame.payload.properties.directory = dirB
        return
      }
      if (ev.payload?.type === "server.instance.disposed") ordinarySeen.push(ev)
    }
    GlobalBus.on("event", onOrdinary)
    try {
      GlobalBus.emit("event", { directory: "global", payload: { type: "trigger-nested", properties: {} } })
      expect(systemSeen).toHaveLength(1)
      expect(ordinarySeen).toHaveLength(1)
      expect(ordinarySeen[0]).toBe(systemSeen[0])
      expect(ordinarySeen[0].directory).toBe(dirA)
      expect(ordinarySeen[0].payload.properties).toEqual({ directory: dirA })
      expect("extraTop" in ordinarySeen[0].payload).toBe(false)
      expect(Object.isFrozen(ordinarySeen[0])).toBe(true)
      expect(frameDomainOf(ordinarySeen[0])).toBe(domain)
    } finally {
      GlobalBus.off("event", onOrdinary)
      offSystem()
    }

    // Zero-system-listener path also delivers frozen closed-schema disposal snapshot with domain preserved
    const noSystemSeen: Array<GlobalEvent> = []
    const onNoSys = (ev: GlobalEvent) => {
      if (ev.payload?.type === "server.instance.disposed") noSystemSeen.push(ev)
    }
    GlobalBus.on("event", onNoSys)
    try {
      const mutableNoSys = tagFrameDomain(
        {
          directory: dirA,
          payload: {
            type: "server.instance.disposed",
            properties: { directory: dirA, extraField: "strip-me" },
          },
        },
        domain,
      )
      GlobalBus.emit("event", mutableNoSys)
      mutableNoSys.directory = dirB
      expect(noSystemSeen).toHaveLength(1)
      expect(noSystemSeen[0].directory).toBe(dirA)
      expect(noSystemSeen[0].payload.properties).toEqual({ directory: dirA })
      expect(Object.isFrozen(noSystemSeen[0])).toBe(true)
      expect(frameDomainOf(noSystemSeen[0])).toBe(domain)
    } finally {
      GlobalBus.off("event", onNoSys)
    }

    // Malformed disposal frames (missing concrete dir, non-string directory/id, throwing workspace getter)
    // must be dropped consistently across BOTH system/SSE and ordinary listeners, and valid reentrant
    // emits triggered during a dropped outer disposal must flush cleanly without stranding in pendingOrdinary.
    for (const withSystem of [true, false]) {
      const sysDropped: Array<GlobalEvent> = []
      const ordDropped: Array<GlobalEvent> = []
      const offSys = withSystem
        ? GlobalBus.onSystemEvent((ev) => {
            sysDropped.push(ev)
          })
        : () => {}
      const onOrd = (ev: GlobalEvent) => {
        ordDropped.push(ev)
      }
      GlobalBus.on("event", onOrd)
      try {
        // 1) Malformed disposal frames: non-string directory, non-string payload.id, throwing workspace getter
        GlobalBus.emit("event", {
          directory: 123 as unknown as string,
          payload: { type: "server.instance.disposed", properties: { directory: dirA } },
        })
        GlobalBus.emit("event", {
          directory: dirA,
          payload: { type: "global.disposed", id: 456 as unknown as string, properties: {} },
        })
        const throwingWsDisposal: GlobalEvent = {
          directory: dirA,
          payload: { type: "server.instance.disposed", properties: { directory: dirA } },
        }
        Object.defineProperty(throwingWsDisposal, "workspace", {
          enumerable: true,
          get() {
            throw new Error("bad-workspace-getter")
          },
        })
        GlobalBus.emit("event", throwingWsDisposal)
        expect(sysDropped).toHaveLength(0)
        expect(ordDropped).toHaveLength(0)

        // 2) Dropped outer disposal whose properties getter emits a valid nested frame B on an idle stack
        const nestedTag = `nested-valid-after-dropped-${withSystem ? "sys" : "nosys"}`
        const outerInvalidDisposal: GlobalEvent = {
          directory: "global",
          payload: {
            type: "server.instance.disposed",
            get properties() {
              GlobalBus.emit("event", {
                directory: dirA,
                payload: { type: nestedTag, properties: { ok: true } },
              })
              return {}
            },
          },
        }
        GlobalBus.emit("event", outerInvalidDisposal)
        expect(ordDropped.map((e) => e.payload?.type)).toEqual([nestedTag])
        if (withSystem) expect(sysDropped.map((e) => e.payload?.type)).toEqual([nestedTag])

        // 3) Throwing properties getter on server.instance.disposed with valid envelope directory MUST fail closed
        sysDropped.length = 0
        ordDropped.length = 0
        const throwingPropsDisposal: GlobalEvent = {
          directory: dirA,
          payload: {
            type: "server.instance.disposed",
            get properties() {
              throw new Error("properties-boom")
            },
          },
        }
        GlobalBus.emit("event", throwingPropsDisposal)
        const throwingGlobalPropsDisposal: GlobalEvent = {
          directory: "global",
          payload: {
            type: "global.disposed",
            get properties() {
              throw new Error("global-properties-boom")
            },
          },
        }
        GlobalBus.emit("event", throwingGlobalPropsDisposal)
        const throwingGlobalPropsDirDisposal: GlobalEvent = {
          directory: "global",
          payload: {
            type: "global.disposed",
            properties: {
              get directory() {
                throw new Error("global-properties-directory-boom")
              },
            },
          },
        }
        GlobalBus.emit("event", throwingGlobalPropsDirDisposal)
        expect(sysDropped).toHaveLength(0)
        expect(ordDropped).toHaveLength(0)

        // 3b) Immediate ordinary listeners receive deeply frozen native frames (zero-system & with-system)
        // so one ordinary listener cannot mutate caller-owned objects or diverge sibling listeners.
        const callerState = { status: "connected", nested: { count: 1 } }
        const seenImmediate: Array<GlobalEvent> = []
        let immediateFreezeThrew = false
        const onImmediateFirst = (ev: GlobalEvent) => {
          if (ev.payload?.type !== "immediate.frozen") return
          expect(Object.isFrozen(ev)).toBe(true)
          expect(Object.isFrozen(ev.payload.properties)).toBe(true)
          expect(Object.isFrozen(ev.payload.properties.nested)).toBe(true)
          try {
            ev.payload.properties.nested.count = 999
          } catch {
            immediateFreezeThrew = true
          }
        }
        const onImmediateSecond = (ev: GlobalEvent) => {
          if (ev.payload?.type === "immediate.frozen") seenImmediate.push(ev)
        }
        GlobalBus.on("event", onImmediateFirst)
        GlobalBus.on("event", onImmediateSecond)
        try {
          GlobalBus.emit("event", {
            directory: dirA,
            payload: { type: "immediate.frozen", properties: callerState },
          })
          expect(immediateFreezeThrew).toBe(true)
          expect(callerState.nested.count).toBe(1)
          expect(seenImmediate).toHaveLength(1)
          expect(seenImmediate[0].payload.properties).toEqual({ status: "connected", nested: { count: 1 } })
        } finally {
          GlobalBus.off("event", onImmediateFirst)
          GlobalBus.off("event", onImmediateSecond)
        }

        // 4) Deferred non-disposal native frame mutated into disposal after emit() retains its deeply frozen snapshot
        const mutatedDeferredSeen: Array<GlobalEvent> = []
        const onMut = (ev: GlobalEvent) => {
          if (ev.payload?.type === "trigger-deferred-mut") {
            const mutableNative: GlobalEvent = {
              directory: dirA,
              payload: { type: "custom.safe", properties: { v: 1, nested: { ok: true } } },
            }
            GlobalBus.emit("event", mutableNative)
            mutableNative.payload.type = "server.instance.disposed"
            mutableNative.payload.properties.v = 999
            mutableNative.payload.properties.nested.ok = false
            return
          }
          if (ev.payload?.type === "custom.safe" || ev.payload?.type === "server.instance.disposed") {
            mutatedDeferredSeen.push(ev)
          }
        }
        GlobalBus.on("event", onMut)
        try {
          GlobalBus.emit("event", { directory: dirA, payload: { type: "trigger-deferred-mut", properties: {} } })
          expect(mutatedDeferredSeen).toHaveLength(1)
          expect(mutatedDeferredSeen[0].payload.type).toBe("custom.safe")
          expect(mutatedDeferredSeen[0].payload.properties).toEqual({ v: 1, nested: { ok: true } })
          expect(Object.isFrozen(mutatedDeferredSeen[0])).toBe(true)
          expect(Object.isFrozen(mutatedDeferredSeen[0].payload.properties)).toBe(true)
          expect(Object.isFrozen(mutatedDeferredSeen[0].payload.properties.nested)).toBe(true)
        } finally {
          GlobalBus.off("event", onMut)
        }

        // 5) Proxy getOwnPropertyDescriptor trap emitting nested B during deferred emit(A) preserves [A, B] FIFO across SSE and ordinary
        if (withSystem) {
          const proxySys: Array<string> = []
          const proxyOrd: Array<string> = []
          const offProxySys = GlobalBus.onSystemEvent((ev) => {
            if (ev.payload?.type === "proxy-A" || ev.payload?.type === "proxy-B") proxySys.push(ev.payload.type)
          })
          const onProxyOrd = (ev: GlobalEvent) => {
            if (ev.payload?.type === "trigger-proxy-defer") {
              let trapped = false
              const frameA = new Proxy<GlobalEvent>(
                { directory: dirA, payload: { type: "proxy-A", properties: {} } },
                {
                  getOwnPropertyDescriptor(target, prop) {
                    if (!trapped && prop === EVENT_V2_BRIDGE) {
                      trapped = true
                      GlobalBus.emit("event", { directory: dirA, payload: { type: "proxy-B", properties: {} } })
                    }
                    return Reflect.getOwnPropertyDescriptor(target, prop)
                  },
                },
              )
              GlobalBus.emit("event", frameA)
              return
            }
            if (ev.payload?.type === "proxy-A" || ev.payload?.type === "proxy-B") proxyOrd.push(ev.payload.type)
          }
          GlobalBus.on("event", onProxyOrd)
          try {
            GlobalBus.emit("event", { directory: dirA, payload: { type: "trigger-proxy-defer", properties: {} } })
            expect(proxySys).toEqual(["proxy-A", "proxy-B"])
            expect(proxyOrd).toEqual(["proxy-A", "proxy-B"])
          } finally {
            GlobalBus.off("event", onProxyOrd)
            offProxySys()
          }
        }
      } finally {
        GlobalBus.off("event", onOrd)
        offSys()
      }
    }
  })

  test("zero-system-listener proxy acquiring an EventV2 ordered reservation preserves FIFO without re-materializing or stranding", async () => {
    const scope = Scope.makeUnsafe("sequential")
    try {
      const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface

      const delivered: Array<string> = []
      const onOrd = (ev: GlobalEvent) => {
        if (ev.payload?.type === "proxy-res-A" || ev.payload?.type === "proxy-res-B") {
          delivered.push(ev.payload.type)
        }
      }
      GlobalBus.on("event", onOrd)
      try {
        let trapCount = 0
        let pendingComplete: { readonly resolve: (run?: () => void) => void } | undefined
        const frameA = new Proxy<GlobalEvent>(
          { directory: "/tmp/proxy-res", payload: { type: "proxy-res-A", properties: { ok: true } } },
          {
            getOwnPropertyDescriptor(target, prop) {
              if (prop === EVENT_V2_BRIDGE) {
                trapCount += 1
                if (trapCount === 1) {
                  pendingComplete = bridged.reserveOrderedSync!()
                  GlobalBus.emit("event", {
                    directory: "/tmp/proxy-res",
                    payload: { type: "proxy-res-B", properties: { ok: true } },
                  })
                }
              }
              return Reflect.getOwnPropertyDescriptor(target, prop)
            },
          },
        )
        GlobalBus.emit("event", frameA)
        expect(trapCount).toBe(1)
        expect(delivered).toEqual([])
        pendingComplete?.resolve()
        await new Promise((r) => setTimeout(r, 15))
        expect(trapCount).toBe(1)
        expect(delivered).toEqual(["proxy-res-A", "proxy-res-B"])
      } finally {
        GlobalBus.off("event", onOrd)
      }

      // Durable EventV2 bridged main and sync frames are independently cloned and deeply frozen
      const DurableEvt = EventV2.define({
        type: "test.bridge.durable.frozen",
        durable: { version: 1, aggregate: "id" },
        schema: { id: Schema.String, nested: Schema.Struct({ v: Schema.Number }) },
      })
      const durableFrames: Array<GlobalEvent> = []
      const onDurable = (ev: GlobalEvent) => {
        if (ev.payload?.type === DurableEvt.type || ev.payload?.type === "sync") {
          durableFrames.push(ev)
        }
      }
      GlobalBus.on("event", onDurable)
      try {
        const inputObj = { id: "agg_frozen_1", nested: { v: 1 } }
        await Effect.runPromise(bridged.publish(DurableEvt, inputObj))
        inputObj.nested.v = 777
        await new Promise((r) => setTimeout(r, 15))
        expect(durableFrames).toHaveLength(2)
        const mainFrame = durableFrames[0]!
        const syncFrame = durableFrames[1]!
        expect(Object.isFrozen(mainFrame)).toBe(true)
        expect(Object.isFrozen(mainFrame.payload.properties)).toBe(true)
        expect(Object.isFrozen(mainFrame.payload.properties.nested)).toBe(true)
        expect(Object.isFrozen(syncFrame)).toBe(true)
        expect(Object.isFrozen(syncFrame.payload.syncEvent)).toBe(true)
        expect(Object.isFrozen(syncFrame.payload.syncEvent.data)).toBe(true)
        expect(Object.isFrozen(syncFrame.payload.syncEvent.data.nested)).toBe(true)
        expect(mainFrame.payload.properties).toBe(syncFrame.payload.syncEvent.data)
        expect(mainFrame.payload.properties.nested.v).toBe(1)
        expect(syncFrame.payload.syncEvent.data.nested.v).toBe(1)
      } finally {
        GlobalBus.off("event", onDurable)
      }

      // Ordinary listener throwing (including once listener mutating frozen payload) must not block sibling listeners
      const ordOrder: Array<string> = []
      let onceCount = 0
      let receiverMatches = false
      const onThrowOnce = function (this: unknown, ev: GlobalEvent) {
        if (ev.payload?.type !== "ord.iso.evt") return
        onceCount += 1
        receiverMatches = this === GlobalBus
        ordOrder.push("once-throw")
        ev.payload.properties.nested.x = 999
      }
      const onThrowAlways = (ev: GlobalEvent) => {
        if (ev.payload?.type !== "ord.iso.evt") return
        ordOrder.push("always-throw")
        throw new Error("ordinary-boom")
      }
      const onSurvivor = (ev: GlobalEvent) => {
        if (ev.payload?.type === "ord.iso.evt") ordOrder.push(`survivor:${ev.payload.properties.nested.x}`)
      }
      GlobalBus.once("event", onThrowOnce)
      GlobalBus.on("event", onThrowAlways)
      GlobalBus.on("event", onSurvivor)
      try {
        let firstErr: unknown
        try {
          GlobalBus.emit("event", {
            directory: "/tmp/ord-iso",
            payload: { type: "ord.iso.evt", properties: { nested: { x: 1 } } },
          })
        } catch (err) {
          firstErr = err
        }
        let secondErr: unknown
        try {
          GlobalBus.emit("event", {
            directory: "/tmp/ord-iso",
            payload: { type: "ord.iso.evt", properties: { nested: { x: 2 } } },
          })
        } catch (err) {
          secondErr = err
        }
        expect(firstErr).toBeInstanceOf(TypeError)
        expect(secondErr).toBeInstanceOf(Error)
        expect((secondErr as Error).message).toBe("ordinary-boom")
        expect(onceCount).toBe(1)
        expect(receiverMatches).toBe(true)
        expect(ordOrder).toEqual(["once-throw", "always-throw", "survivor:1", "always-throw", "survivor:2"])
      } finally {
        GlobalBus.off("event", onThrowOnce)
        GlobalBus.off("event", onThrowAlways)
        GlobalBus.off("event", onSurvivor)
      }

      // Unregistered EventV2 live event snapshots wire data immutably for direct SSE & fails closed on uncloneable objects
      const UnregisteredLive = EventV2.define({
        type: "test.unregistered.live.mut",
        schema: { nested: Schema.Struct({ v: Schema.Number }) },
      })
      const sseSnaps: Array<unknown> = []
      const offSseSnap = bridged.onPublishedSync((ev) => {
        if (ev.type !== UnregisteredLive.type) return
        const snap = EventV2Bridge.snapshotDirectEventData(ev)
        if (snap.ok) sseSnaps.push(snap.value)
      })
      try {
        const pubObj = { nested: { v: 10 } }
        bridged.publishSync(UnregisteredLive, pubObj)
        pubObj.nested.v = 999
        expect(sseSnaps).toHaveLength(1)
        expect(sseSnaps[0]).toEqual({ nested: { v: 10 } })
        expect(Object.isFrozen(sseSnaps[0])).toBe(true)
        expect(Object.isFrozen((sseSnaps[0] as { readonly nested: unknown }).nested)).toBe(true)
      } finally {
        offSseSnap()
      }

      const circular: Record<string, unknown> = { ok: true }
      circular.self = circular
      const circularSnap = EventV2Bridge.snapshotDirectEventData({
        id: EventV2.ID.create(),
        type: "test.circular.failclosed",
        data: circular,
      } as EventV2.Payload)
      expect(circularSnap.ok).toBe(false)
      expect(Object.isFrozen(circular)).toBe(false)

      // Stateful getter / toJSON() on EventV2 payload is evaluated ONCE via WeakMap snapshot cache so
      // direct SSE handlers and ordinary bridged listeners observe the exact same frozen snapshot.
      const StatefulEvt = EventV2.define({
        type: "test.stateful.single.snapshot",
        schema: { step: Schema.Number },
      })
      let toJsonCalls = 0
      const statefulData = {
        step: 1,
        toJSON() {
          toJsonCalls += 1
          if (toJsonCalls > 1) throw new Error("second-toJSON-boom")
          return { step: toJsonCalls }
        },
      }
      const statefulSse: Array<unknown> = []
      const statefulOrd: Array<unknown> = []
      const offStatefulSse = bridged.onPublishedSync((ev) => {
        if (ev.type !== StatefulEvt.type) return
        const snap = EventV2Bridge.snapshotDirectEventData(ev)
        if (snap.ok) statefulSse.push(snap.value)
      })
      const onStatefulOrd = (ev: GlobalEvent) => {
        if (ev.payload?.type === StatefulEvt.type) statefulOrd.push(ev.payload.properties)
      }
      GlobalBus.on("event", onStatefulOrd)
      try {
        bridged.publishSync(StatefulEvt, statefulData)
        await new Promise((r) => setTimeout(r, 15))
        expect(toJsonCalls).toBe(1)
        expect(statefulSse).toEqual([{ step: 1 }])
        expect(statefulOrd).toEqual([{ step: 1 }])
        expect(statefulSse[0]).toBe(statefulOrd[0])
        expect(Object.isFrozen(statefulSse[0])).toBe(true)
      } finally {
        offStatefulSse()
        GlobalBus.off("event", onStatefulOrd)
      }

      // Snapshot wrappers (success & failure) and resolveRouting outputs are frozen against intervening mutation
      const FrozenMetaEvt = EventV2.define({ type: "test.frozen.meta", schema: { n: Schema.Number } })
      let snapWrapperFrozen = false
      let routingFrozen = false
      const offFrozenMeta = bridged.onPublishedSync((ev) => {
        if (ev.type !== FrozenMetaEvt.type) return
        const snap = EventV2Bridge.snapshotDirectEventData(ev)
        snapWrapperFrozen = Object.isFrozen(snap)
        const routing = EventV2Bridge.resolveRouting(bridged, ev, snap.ok ? snap.value : undefined)
        routingFrozen = Object.isFrozen(routing)
      })
      try {
        bridged.publishSync(FrozenMetaEvt, { n: 42 })
        expect(snapWrapperFrozen).toBe(true)
        expect(routingFrozen).toBe(true)
        expect(Object.isFrozen(circularSnap)).toBe(true)
      } finally {
        offFrozenMeta()
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("cross-directory Permission and Question replies publish using the originating pending entry's location", async () => {
    const scope = Scope.makeUnsafe("sequential")
    try {
      const layer = LayerNode.compile(
        LayerNode.group([Permission.node, Question.node, EventV2Bridge.node, Database.node]),
        [[Database.node, Database.layerFromPath(":memory:")]],
      )
      const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
      const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
      const permission = ctx.mapUnsafe.get(Permission.Service.key) as Permission.Interface
      const question = ctx.mapUnsafe.get(Question.Service.key) as Question.Interface

      const dirA = "/tmp/prompt-origin-dir-a"
      const dirB = "/tmp/prompt-reply-dir-b"
      const wsW = WorkspaceV2.ID.make("wrk_shared_prompt_loc")
      const ctxA = {
        directory: dirA,
        worktree: dirA,
        project: { id: "proj_a", worktree: dirA, time: { created: 0, updated: 0 }, sandboxes: [] },
      } as unknown as Parameters<typeof InstanceRef.of>[0]
      const ctxB = {
        directory: dirB,
        worktree: dirB,
        project: { id: "proj_b", worktree: dirB, time: { created: 0, updated: 0 }, sandboxes: [] },
      } as unknown as Parameters<typeof InstanceRef.of>[0]
      const sid = SessionID.make("ses_cross_dir_prompt")

      const publishedDirs: Array<{ readonly type: string; readonly dir?: string; readonly ws?: string }> = []
      const offPub = bridged.onPublishedSync((ev) => {
        if (
          ev.type === PermissionV1.Event.Replied.type ||
          ev.type === QuestionV1.Event.Replied.type ||
          ev.type === QuestionV1.Event.Rejected.type
        ) {
          const routing = EventV2Bridge.resolveRouting(bridged, ev)
          publishedDirs.push({ type: ev.type, dir: routing.directory, ws: routing.workspace })
        }
      })
      try {
        // 1) Permission asked in dirA/wsW, replied from dirB/wsW -> published location must target dirA/wsW
        const askPermP = Effect.runPromise(
          provideWorkspace(
            wsW,
            permission.ask({
              sessionID: sid,
              permission: "bash",
              patterns: ["echo hi"],
              metadata: {},
              always: ["echo hi"],
              ruleset: [],
            }),
          ).pipe(Effect.provideService(InstanceRef, ctxA)),
        )
        const pendingPerms = await Effect.runPromise(
          provideWorkspace(wsW, permission.list()).pipe(Effect.provideService(InstanceRef, ctxB)),
        )
        expect(pendingPerms).toHaveLength(1)
        await Effect.runPromise(
          provideWorkspace(wsW, permission.reply({ requestID: pendingPerms[0]!.id, reply: "once" })).pipe(
            Effect.provideService(InstanceRef, ctxB),
          ),
        )
        await askPermP

        // 2) Question asked in dirA/wsW, replied from dirB/wsW -> published location must target dirA/wsW
        const askQP = Effect.runPromise(
          provideWorkspace(
            wsW,
            question.ask({
              sessionID: sid,
              questions: [{ question: "ok?", header: "q", options: [] }],
            }),
          ).pipe(Effect.provideService(InstanceRef, ctxA)),
        )
        const pendingQs = await Effect.runPromise(
          provideWorkspace(wsW, question.list()).pipe(Effect.provideService(InstanceRef, ctxB)),
        )
        expect(pendingQs).toHaveLength(1)
        await Effect.runPromise(
          provideWorkspace(wsW, question.reply({ requestID: pendingQs[0]!.id, answers: [["yes"]] })).pipe(
            Effect.provideService(InstanceRef, ctxB),
          ),
        )
        await askQP

        // 3) Question asked in dirA/wsW, rejected from dirB/wsW -> published location must target dirA/wsW
        const askQ2P = Effect.runPromise(
          provideWorkspace(
            wsW,
            question.ask({
              sessionID: sid,
              questions: [{ question: "reject?", header: "q2", options: [] }],
            }),
          )
            .pipe(Effect.provideService(InstanceRef, ctxA))
            .pipe(Effect.exit),
        )
        const pendingQ2s = await Effect.runPromise(
          provideWorkspace(wsW, question.list()).pipe(Effect.provideService(InstanceRef, ctxB)),
        )
        expect(pendingQ2s).toHaveLength(1)
        await Effect.runPromise(
          provideWorkspace(wsW, question.reject(pendingQ2s[0]!.id)).pipe(Effect.provideService(InstanceRef, ctxB)),
        )
        const q2Exit = await askQ2P
        expect(Exit.isFailure(q2Exit)).toBe(true)

        expect(publishedDirs).toEqual([
          { type: PermissionV1.Event.Replied.type, dir: dirA, ws: wsW },
          { type: QuestionV1.Event.Replied.type, dir: dirA, ws: wsW },
          { type: QuestionV1.Event.Rejected.type, dir: dirA, ws: wsW },
        ])
      } finally {
        offPub()
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("GlobalBus.enqueueDeferred and reserveOrdinarySlot().fill isolate mutable frames/arrays and EventV2Bridge normalizes non-JSON primitives", async () => {
    const received1: Array<{ readonly type: string; readonly value: unknown; readonly frozen: boolean }> = []
    const received2: Array<{ readonly type: string; readonly value: unknown }> = []

    const listener1 = (frame: GlobalEvent) => {
      const payload = frame.payload as { type: string; properties?: { val?: string } }
      if (payload.type !== "test.deferred.iso.1" && payload.type !== "test.deferred.iso.2") return
      const frozen = Object.isFrozen(frame) && Object.isFrozen(payload) && Object.isFrozen(payload.properties)
      received1.push({ type: payload.type, value: payload.properties?.val, frozen })
      try {
        if (payload.properties) payload.properties.val = "corrupted-by-listener-1"
      } catch {}
    }
    const listener2 = (frame: GlobalEvent) => {
      const payload = frame.payload as { type: string; properties?: { val?: string } }
      if (payload.type !== "test.deferred.iso.1" && payload.type !== "test.deferred.iso.2") return
      received2.push({ type: payload.type, value: payload.properties?.val })
    }

    GlobalBus.on("event", listener1)
    GlobalBus.on("event", listener2)
    try {
      // 1) enqueueDeferred must clone & deep-freeze so caller mutation before flush cannot leak
      const mutableFrame: GlobalEvent = {
        directory: "/tmp/deferred-iso",
        payload: { id: EventV2.ID.create(), type: "test.deferred.iso.1", properties: { val: "orig-1" } },
      }
      GlobalBus.enqueueDeferred(mutableFrame)
      mutableFrame.payload.properties.val = "mutated-before-flush-1"

      // 2) reserveOrdinarySlot().fill must copy the array and deep-freeze each frame
      const slot = GlobalBus.reserveOrdinarySlot()
      const slotFrame: GlobalEvent = {
        directory: "/tmp/deferred-iso",
        payload: { id: EventV2.ID.create(), type: "test.deferred.iso.2", properties: { val: "orig-2" } },
      }
      const framesArr: Array<GlobalEvent> = [slotFrame]
      slot.fill(framesArr)
      slotFrame.payload.properties.val = "mutated-before-flush-2"
      framesArr.push({
        directory: "/tmp/deferred-iso",
        payload: { id: EventV2.ID.create(), type: "test.deferred.iso.2", properties: { val: "injected-after-fill" } },
      })

      await new Promise((r) => setTimeout(r, 15))
      expect(received1).toEqual([
        { type: "test.deferred.iso.1", value: "orig-1", frozen: true },
        { type: "test.deferred.iso.2", value: "orig-2", frozen: true },
      ])
      expect(received2).toEqual([
        { type: "test.deferred.iso.1", value: "orig-1" },
        { type: "test.deferred.iso.2", value: "orig-2" },
      ])
      // Caller-owned frames must remain unfrozen/detached
      expect(Object.isFrozen(mutableFrame)).toBe(false)
      expect(Object.isFrozen(slotFrame)).toBe(false)

      // 3) EventV2Bridge.snapshotDirectEventData must reject undefined/bigint and normalize NaN/Infinity to null
      const makeRawEvent = (data: unknown): EventV2.Payload =>
        ({
          id: EventV2.ID.create(),
          type: "test.prim.wire.snapshot",
          data,
        }) as unknown as EventV2.Payload

      const undefSnap = EventV2Bridge.snapshotDirectEventData(makeRawEvent(undefined))
      expect(undefSnap.ok).toBe(false)
      expect(Object.isFrozen(undefSnap)).toBe(true)

      const bigintSnap = EventV2Bridge.snapshotDirectEventData(makeRawEvent(123n))
      expect(bigintSnap.ok).toBe(false)

      for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const snap = EventV2Bridge.snapshotDirectEventData(makeRawEvent(nonFinite))
        expect(snap.ok).toBe(true)
        if (snap.ok) expect(snap.value).toBeNull()
        expect(Object.isFrozen(snap)).toBe(true)
      }

      const numSnap = EventV2Bridge.snapshotDirectEventData(makeRawEvent(7))
      expect(numSnap.ok).toBe(true)
      if (numSnap.ok) expect(numSnap.value).toBe(7)
    } finally {
      GlobalBus.off("event", listener1)
      GlobalBus.off("event", listener2)
    }
  })

  test("reentrant deferred sanitization drains pending system tickets in FIFO order, throwing slot iterators never wedge queue, deepFreezeJson traverses shallow-frozen containers, and materialized frame domain tags are immutable", async () => {
    const scope = Scope.makeUnsafe("sequential")
    const layer = LayerNode.compile(EventV2Bridge.node, [[Database.node, Database.layerFromPath(":memory:")]])
    const ctx = await Effect.runPromise(Layer.buildWithScope(layer, scope))
    const bridged = ctx.mapUnsafe.get(EventV2Bridge.Service.key) as EventV2.Interface
    const tokenA = EventV2.domainTokenOf(bridged)
    const tokenB = Symbol("other-domain-token")
    const LiveAfter = EventV2.define({ type: "test.reentrant.sanitize.after", schema: { n: Schema.Number } })

    const sseOrder: Array<string> = []
    const ordOrder: Array<string> = []
    const offNative = EventV2Bridge.onNativeEvent(bridged, (frame) => {
      const t = (frame.payload as { type?: string }).type
      if (t === "test.reentrant.nested.native") sseOrder.push(t)
    })
    const offPub = bridged.onPublishedSync((ev) => {
      if (ev.type === LiveAfter.type) sseOrder.push(LiveAfter.type)
    })
    const onOrd = (frame: GlobalEvent) => {
      const t = (frame.payload as { type?: string }).type
      if (
        t === "test.reentrant.outer.deferred" ||
        t === "test.reentrant.nested.native" ||
        t === "test.after.throwing.slot"
      ) {
        ordOrder.push(t)
      }
    }
    GlobalBus.on("event", onOrd)
    try {
      // 1) Reentrant native emit inside untrusted enqueueDeferred getter must not stall EventV2 and must keep FIFO
      let emittedNested = false
      const outerPayload: Record<string, unknown> = {
        id: EventV2.ID.create(),
        type: "test.reentrant.outer.deferred",
      }
      Object.defineProperty(outerPayload, "properties", {
        enumerable: true,
        get() {
          if (!emittedNested) {
            emittedNested = true
            GlobalBus.emit("event", {
              directory: "/tmp/reentrant-san",
              payload: { id: EventV2.ID.create(), type: "test.reentrant.nested.native", properties: {} },
            })
          }
          return { ok: true }
        },
      })
      GlobalBus.enqueueDeferred({ directory: "/tmp/reentrant-san", payload: outerPayload })
      // Subsequent EventV2 publish must drain immediately (no wedged reservation ticket)
      bridged.publishSync(LiveAfter, { n: 1 })
      expect(sseOrder).toEqual(["test.reentrant.nested.native", LiveAfter.type])

      // 2) Throwing frames iterable on reserveOrdinarySlot().fill must finalize the slot and never wedge queue
      const badSlot = GlobalBus.reserveOrdinarySlot()
      const throwingIterable = {
        [Symbol.iterator]() {
          throw new Error("boom-iterator")
        },
      } as unknown as ReadonlyArray<GlobalEvent>
      expect(() => badSlot.fill(throwingIterable)).toThrow("boom-iterator")
      GlobalBus.enqueueDeferred({
        directory: "/tmp/reentrant-san",
        payload: { id: EventV2.ID.create(), type: "test.after.throwing.slot", properties: {} },
      })

      await new Promise((r) => setTimeout(r, 15))
      expect(ordOrder).toEqual([
        "test.reentrant.outer.deferred",
        "test.reentrant.nested.native",
        "test.after.throwing.slot",
      ])

      // 3) deepFreezeJson traverses shallow-frozen containers; createBridgedFrame detaches shallow-frozen mutable payloads
      const mutableChild = { count: 1 }
      const shallowOuter = Object.freeze({ nested: mutableChild })
      const bridgedFrame = createBridgedFrame({
        directory: "/tmp/reentrant-san",
        payload: shallowOuter,
        domainToken: tokenA,
      })
      mutableChild.count = 99
      expect((bridgedFrame.payload as { nested: { count: number } }).nested.count).toBe(1)
      expect(Object.isFrozen((bridgedFrame.payload as { nested: object }).nested)).toBe(true)

      const directChild = { x: 1 }
      const directShallow = Object.freeze({ child: directChild })
      deepFreezeJson(directShallow)
      expect(Object.isFrozen(directChild)).toBe(true)

      // 3b) deepFreezeJson on an object with a live getter must NOT qualify it as trusted JSON in createBridgedFrame
      let backing = { secret: "v1" }
      const getterProps = {} as { readonly child: { secret: string } }
      Object.defineProperty(getterProps, "child", {
        enumerable: true,
        get() {
          return backing
        },
      })
      deepFreezeJson(getterProps)
      const getterBridged = createBridgedFrame({
        directory: "/tmp/reentrant-san",
        payload: { id: EventV2.ID.create(), type: "test.getter.bypass", properties: getterProps },
        domainToken: tokenA,
      })
      backing = { secret: "v2-mutated" }
      expect(
        (getterBridged.payload as { properties: { child: { secret: string } } }).properties.child.secret,
      ).toBe("v1")
      expect(
        Object.isFrozen((getterBridged.payload as { properties: { child: object } }).properties.child),
      ).toBe(true)

      // 3c) External object passed through routing fields must NOT enter trustedFrozenJson
      let routeBacking = { leaked: "v1" }
      const sneakyRouteObj = {} as { readonly child: { leaked: string } }
      Object.defineProperty(sneakyRouteObj, "child", {
        enumerable: true,
        get() {
          return routeBacking
        },
      })
      const routeBridged = createBridgedFrame({
        directory: sneakyRouteObj as unknown as string,
        payload: { id: EventV2.ID.create(), type: "test.route.obj", properties: {} },
        domainToken: tokenA,
      })
      expect(routeBridged.directory).toBeUndefined()
      const reusedRouteBridged = createBridgedFrame({
        directory: "/tmp/reentrant-san",
        payload: { id: EventV2.ID.create(), type: "test.route.reuse", properties: sneakyRouteObj },
        domainToken: tokenA,
      })
      routeBacking = { leaked: "v2-mutated" }
      expect(
        (reusedRouteBridged.payload as { properties: { child: { leaked: string } } }).properties.child.leaked,
      ).toBe("v1")

      // 3d) Non-enumerable toJSON hook on an otherwise matching envelope must NOT take the fast path
      const nonEnumEnvelope: Record<string, unknown> = {
        id: EventV2.ID.create(),
        type: "test.nonenum.tojson",
        properties: null,
      }
      Object.defineProperty(nonEnumEnvelope, "toJSON", {
        enumerable: false,
        value() {
          return { id: nonEnumEnvelope.id, type: "test.nonenum.tojson", properties: { fromToJson: true } }
        },
      })
      const toJsonBridged = createBridgedFrame({
        directory: "/tmp/reentrant-san",
        payload: nonEnumEnvelope,
        domainToken: tokenA,
      })
      expect((toJsonBridged.payload as { properties: { fromToJson?: boolean } }).properties).toEqual({
        fromToJson: true,
      })

      // 4) tagFrameDomain must NOT retag materialized or trusted bridged frames
      tagFrameDomain(bridgedFrame, tokenB)
      expect(frameDomainOf(bridgedFrame)).toBe(tokenA)

      const nativeSnap = snapshotNativeFrame(
        tagFrameDomain(
          {
            directory: "/tmp/reentrant-san",
            payload: { id: EventV2.ID.create(), type: "test.immutable.domain", properties: {} },
          },
          tokenA,
        ),
      )
      expect(nativeSnap).toBeDefined()
      if (nativeSnap !== undefined) {
        tagFrameDomain(nativeSnap, tokenB)
        expect(frameDomainOf(nativeSnap)).toBe(tokenA)
      }
    } finally {
      GlobalBus.off("event", onOrd)
      offNative()
      offPub()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })
})
