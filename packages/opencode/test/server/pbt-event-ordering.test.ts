import { Database } from "@opencode-ai/core/database/database"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { SessionTreeActivityEvent } from "@opencode-ai/schema/session-tree-activity-event"
import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Exit, ManagedRuntime, Schema, Stream } from "effect"
import FastCheck from "fast-check"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { EVENT_V2_BRIDGE, GlobalBus, isBridgedFrame, snapshotNativeFrame, type GlobalEvent } from "@/bus/global"
import { EventV2Bridge } from "@/event-v2-bridge"
import { readNativeGlobalFrame } from "@/server/routes/instance/httpapi/handlers/global"
import { SessionID } from "@/session/schema"

const TestLiveEvent = EventV2.define({
  type: "test.pbt3.live",
  schema: {
    seq: Schema.Number,
  },
})

const TestDurableEvent = EventV2.define({
  type: "test.pbt3.durable",
  durable: {
    version: 1,
    aggregate: "id",
  },
  schema: {
    id: Schema.String,
    seq: Schema.Number,
  },
})

function makeEventStack(dbFile: string) {
  return LayerNode.compile(
    LayerNode.group([EventV2Bridge.node, EventV2.node, Database.node]),
    [[Database.node, Database.layerFromPath(dbFile)]],
  )
}

describe("PBT-3 & Regressions (R7/R8): EventV2, GlobalBus, EventV2Bridge & total ordering", () => {
  test("PBT-3: concurrent durable publishes + live sync publishes maintain identical total order across dual same-DB runtimes (seed 128129, 200 runs)", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pbt3-event-"))
    const dbFile = path.join(tmpDir, "events.db")
    const rtA = ManagedRuntime.make(makeEventStack(dbFile))
    const rtB = ManagedRuntime.make(makeEventStack(dbFile))
    const rtMem = ManagedRuntime.make(makeEventStack(":memory:"))

    try {
      const [evA, brA] = await rtA.runPromise(Effect.all([EventV2.Service, EventV2Bridge.Service]))
      const [evB, brB] = await rtB.runPromise(Effect.all([EventV2.Service, EventV2Bridge.Service]))
      const [evM] = await rtMem.runPromise(Effect.all([EventV2.Service]))

      expect(EventV2.domainTokenOf(evA)).toBe(EventV2.domainTokenOf(evB))
      expect(EventV2.domainTokenOf(evA)).not.toBe(EventV2.domainTokenOf(evM))
      expect(EventV2.domainKeyOf(evA)).toBe(await fs.realpath(dbFile))

      type Op = { readonly runtime: "A" | "B"; readonly kind: "durable" | "sync"; readonly aggIdx: number }
      const opArb: FastCheck.Arbitrary<Op> = FastCheck.record({
        runtime: FastCheck.constantFrom("A" as const, "B" as const),
        kind: FastCheck.constantFrom("durable" as const, "sync" as const),
        aggIdx: FastCheck.integer({ min: 0, max: 2 }),
      })

      let runNo = 0
      await FastCheck.assert(
        FastCheck.asyncProperty(FastCheck.array(opArb, { minLength: 2, maxLength: 10 }), async (ops) => {
          runNo += 1
          const seenA: string[] = []
          const seenB: string[] = []
          const seenBus: string[] = []
          const tagOf = (type: string, data: unknown): string | undefined => {
            if (type === TestLiveEvent.type) return `live:${(data as { seq: number }).seq}`
            if (type === TestDurableEvent.type) return `dur:${(data as { seq: number }).seq}`
            return undefined
          }
          const offA = brA.onPublishedSync((e) => {
            const t = tagOf(e.type, e.data)
            if (t !== undefined) seenA.push(t)
          })
          const offB = brB.onPublishedSync((e) => {
            const t = tagOf(e.type, e.data)
            if (t !== undefined) seenB.push(t)
          })
          const onBus = (frame: GlobalEvent) => {
            const p = frame.payload as { type?: string; properties?: unknown }
            if (typeof p.type !== "string") return
            const t = tagOf(p.type, p.properties)
            if (t !== undefined) seenBus.push(t)
          }
          GlobalBus.on("event", onBus)
          try {
            // Interleave concurrent durable SQLite commits across both runtimes with synchronous live publishes
            const tasks: Array<Promise<unknown>> = []
            const expectedTags: string[] = []
            for (let i = 0; i < ops.length; i++) {
              const op = ops[i]!
              const seq = runNo * 100 + i
              const bridge = op.runtime === "A" ? brA : brB
              if (op.kind === "sync") {
                expectedTags.push(`live:${seq}`)
                bridge.publishSync(TestLiveEvent, { seq })
                continue
              }
              const aggID = `agg_pbt3_${runNo}_${op.aggIdx}`
              expectedTags.push(`dur:${seq}`)
              const rt = op.runtime === "A" ? rtA : rtB
              tasks.push(
                rt.runPromise(
                  bridge.publish(TestDurableEvent, {
                    id: aggID,
                    seq,
                  }),
                ),
              )
            }
            if (tasks.length > 0) await Promise.all(tasks)
            // publishSync defers GlobalBus.emit off the L0 stack via microtask
            await Promise.resolve()
            expect(seenA.length).toBe(ops.length)
            expect([...seenA].sort()).toEqual([...expectedTags].sort())
            expect(seenA).toEqual(seenB)
            expect(seenBus).toEqual(seenA)
          } finally {
            offA()
            offB()
            GlobalBus.off("event", onBus)
          }
        }),
        { seed: 128129, numRuns: 200 },
      )

      // Nested SQLite transaction fail-fast for EventV2.remove
      const nestedRemoveExit = await rtA.runPromise(
        Effect.gen(function* () {
          const database = yield* Database.Service
          return yield* database.db.transaction(() => evA.remove("agg_nested_tx").pipe(Effect.exit)).pipe(Effect.exit)
        }),
      )
      expect(Exit.isSuccess(nestedRemoveExit)).toBe(true)
      if (Exit.isSuccess(nestedRemoveExit)) {
        expect(Exit.isFailure(nestedRemoveExit.value)).toBe(true)
      }

      // Same-DB cross-runtime durable() wakeup via domain PubSub.sliding(1)
      const wakeSessionID = SessionID.make("ses_durable_wake_1")
      const durableStream = evA.durable({ aggregateID: wakeSessionID })
      const firstTwo = rtA.runPromise(durableStream.pipe(Stream.take(2), Stream.runCollect))
      await Bun.sleep(20)
      await rtB.runPromise(
        evB.publish(SessionEvent.Moved, {
          timestamp: DateTime.nowUnsafe(),
          sessionID: wakeSessionID,
          location: { directory: AbsolutePath.make("/tmp/w1") },
        }),
      )
      await rtB.runPromise(
        evB.publish(SessionEvent.Moved, {
          timestamp: DateTime.nowUnsafe(),
          sessionID: wakeSessionID,
          location: { directory: AbsolutePath.make("/tmp/w2") },
        }),
      )
      const collected = await firstTwo
      expect(collected.length).toBe(2)

      // Duplicate fn ref unsubscription across runtimes preserves surviving runtime listener
      const sharedHits: number[] = []
      const sharedFn = (e: EventV2.Payload) => {
        if (e.type === TestLiveEvent.type) sharedHits.push((e.data as { seq: number }).seq)
      }
      const offDupA = brA.onPublishedSync(sharedFn)
      const offDupB = brB.onPublishedSync(sharedFn)
      offDupA()
      brB.publishSync(TestLiveEvent, { seq: 777 })
      offDupB()
      expect(sharedHits).toEqual([777])

      await rtA.dispose()
      let afterDisposeCount = 0
      const onAfter = (f: GlobalEvent) => {
        if (f.payload.type === TestLiveEvent.type) afterDisposeCount += 1
      }
      GlobalBus.on("event", onAfter)
      brB.publishSync(TestLiveEvent, { seq: 888 })
      await Promise.resolve()
      GlobalBus.off("event", onAfter)
      expect(afterDisposeCount).toBe(1)
    } finally {
      await rtA.dispose().catch(() => {})
      await rtB.dispose().catch(() => {})
      await rtMem.dispose().catch(() => {})
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test("R8: GlobalBus throwing prior listeners, reentrant FIFO [1,2,3], deep-freeze snapshot, 100k-deep disposed O(1), and global.disposed ID upgrade", async () => {
    const rt = ManagedRuntime.make(makeEventStack(":memory:"))
    try {
      const [br] = await rt.runPromise(Effect.all([EventV2Bridge.Service]))

      const throwingOrd = () => {
        throw new Error("boom-ord")
      }
      const throwingSys = (frame: GlobalEvent) => {
        try {
          ;(frame.payload as { type: string }).type = "mutated"
        } catch {}
        throw new Error("boom-sys")
      }
      const throwingNative = () => {
        throw new Error("boom-native")
      }

      const receivedNative: GlobalEvent[] = []
      GlobalBus.on("event", throwingOrd)
      const offSysThrow = GlobalBus.onSystemEvent(throwingSys)
      const offNatThrow = EventV2Bridge.onNativeEvent(br, throwingNative)
      const offNatReader = EventV2Bridge.onNativeEvent(br, (f) => {
        receivedNative.push(f)
      })

      try {
        let deep: Record<string, unknown> = { directory: "/repo" }
        for (let i = 0; i < 100_000; i++) deep = { nested: deep }
        const disposedFrame = Object.freeze({
          directory: "/repo",
          payload: Object.freeze({
            type: "server.instance.disposed",
            properties: deep,
          }),
        })
        let directOrdinaryThrown: unknown
        try {
          GlobalBus.emit("event", disposedFrame as unknown as GlobalEvent)
        } catch (err) {
          directOrdinaryThrown = err
        }

        expect(directOrdinaryThrown).toBeInstanceOf(Error)
        expect((directOrdinaryThrown as Error).message).toBe("boom-ord")
        expect(receivedNative.length).toBe(1)
        const d = receivedNative[0]!
        expect(d.directory).toBe("/repo")
        expect(d.payload.type).toBe("server.instance.disposed")
        expect((d.payload as { properties?: { directory?: string } }).properties).toEqual({ directory: "/repo" })
        expect(Object.isFrozen(d)).toBe(true)
        expect(Object.isFrozen(d.payload)).toBe(true)
      } finally {
        GlobalBus.off("event", throwingOrd)
        offSysThrow()
        offNatThrow()
        offNatReader()
      }

      const sysOrder: string[] = []
      const ordOrder: string[] = []
      let reentered = false
      const offSys = GlobalBus.onSystemEvent((f) => {
        if (f.payload.type.startsWith("fifo.")) {
          sysOrder.push(f.payload.type)
          if (f.payload.type === "fifo.1" && !reentered) {
            reentered = true
            let getterFired = false
            const e2 = {
              directory: "/fifo",
              payload: {
                get type() {
                  if (!getterFired) {
                    getterFired = true
                    GlobalBus.emit("event", { directory: "/fifo", payload: { type: "fifo.3", properties: {} } })
                  }
                  return "fifo.2"
                },
                properties: {},
              },
            }
            GlobalBus.emit("event", e2 as unknown as GlobalEvent)
          }
        }
      })
      const onOrd = (f: GlobalEvent) => {
        if (f.payload.type.startsWith("fifo.")) ordOrder.push(f.payload.type)
      }
      GlobalBus.on("event", onOrd)
      try {
        GlobalBus.emit("event", { directory: "/fifo", payload: { type: "fifo.1", properties: {} } })
        expect(sysOrder).toEqual(["fifo.1", "fifo.2", "fifo.3"])
        expect(ordOrder).toEqual(["fifo.1", "fifo.2", "fifo.3"])
      } finally {
        offSys()
        GlobalBus.off("event", onOrd)
      }

      let idReads = 0
      const badGlobal = {
        directory: "",
        payload: {
          type: "global.disposed",
          get id() {
            idReads += 1
            return idReads === 1 ? "x" : "evt_later"
          },
          get syncEvent() {
            return this
          },
          extra: 1n,
        },
      }
      const snapGlobal = snapshotNativeFrame(badGlobal)
      expect(snapGlobal).toBeDefined()
      expect(idReads).toBe(1)
      expect(snapGlobal!.directory).toBe("global")
      expect(snapGlobal!.payload.type).toBe("global.disposed")
      expect(Schema.is(EventV2.ID)((snapGlobal!.payload as { id?: unknown }).id)).toBe(true)
      expect((snapGlobal!.payload as { id?: unknown }).id).not.toBe("evt_later")
      expect((snapGlobal!.payload as { properties?: unknown }).properties).toEqual({})

      const protoDerived = Object.assign(Object.create(String.prototype), { directory: "/repo" })
      const protoSnap = snapshotNativeFrame({
        directory: "global",
        payload: { type: "server.instance.disposed", properties: protoDerived },
      })
      expect(protoSnap?.directory).toBe("/repo")

      let getterReads = 0
      const spoofedGetter = {
        directory: "/repo",
        get [EVENT_V2_BRIDGE]() {
          getterReads += 1
          return true
        },
        payload: { type: "server.instance.disposed", properties: { directory: "/repo" } },
      }
      expect(isBridgedFrame(spoofedGetter)).toBe(false)
      expect(getterReads).toBe(0)
      expect(snapshotNativeFrame(spoofedGetter)?.directory).toBe("/repo")

      const mutableSpoof = {
        directory: "/repo",
        [EVENT_V2_BRIDGE]: true,
        payload: { type: "server.instance.disposed", properties: { directory: "/repo" } },
      }
      expect(isBridgedFrame(mutableSpoof)).toBe(false)

      const realBridged = { directory: "/repo", payload: { type: "test.ok", properties: {} } }
      Object.defineProperty(realBridged, EVENT_V2_BRIDGE, {
        value: true,
        enumerable: false,
        writable: false,
        configurable: false,
      })
      expect(isBridgedFrame(realBridged)).toBe(true)
      expect(snapshotNativeFrame(realBridged)).toBeUndefined()

      const rev = Proxy.revocable({}, {})
      rev.revoke()
      expect(snapshotNativeFrame(rev.proxy)).toBeUndefined()
      expect(snapshotNativeFrame(null)).toBeUndefined()
      const toJsonSnap = snapshotNativeFrame({
        directory: "/repo",
        payload: {
          type: "other",
          toJSON() {
            return { type: SessionTreeActivityEvent.Activity.type, properties: { active: 0 } }
          },
        },
      })
      expect(toJsonSnap?.payload.type).toBe("other")
      expect(JSON.stringify(toJsonSnap)).not.toContain(SessionTreeActivityEvent.Activity.type)
      expect(
        readNativeGlobalFrame({
          directory: "/repo",
          payload: { type: SessionTreeActivityEvent.Activity.type, properties: { active: 0 } },
        }),
      ).toBeUndefined()

      const refLoc: typeof Location.Ref.Type = {
        directory: AbsolutePath.make("/repo-ref"),
        workspaceID: WorkspaceV2.ID.make("wrk_ref"),
      }
      const infoLoc = new Location.Info({
        directory: AbsolutePath.make("/repo-info"),
        project: { id: Project.ID.make("proj_1"), directory: AbsolutePath.make("/repo-info") },
      })
      const movedRefRouting = EventV2Bridge.resolveRouting(br, {
        id: EventV2.ID.create(),
        type: SessionEvent.Moved.type,
        data: { sessionID: SessionID.make("ses_moved"), location: refLoc },
      })
      expect(movedRefRouting.directory).toBe("/repo-ref")
      expect(movedRefRouting.workspace).toBe("wrk_ref")
      expect(movedRefRouting.project).toBeUndefined()

      const infoRouting = EventV2Bridge.resolveRouting(br, {
        id: EventV2.ID.create(),
        type: TestLiveEvent.type,
        location: infoLoc,
        data: { seq: 1 },
      })
      expect(infoRouting.directory).toBe("/repo-info")
      expect(infoRouting.project).toBe("proj_1")

      let overflowFlag = false
      const ch = DrainGuard.makeBoundedSyncChannel<number>(2, () => {
        overflowFlag = true
      })
      ch.offer(1)
      ch.offer(2)
      ch.offer(3)
      expect(overflowFlag).toBe(true)
      const takeExit = await rt.runPromise(ch.take.pipe(Effect.exit))
      expect(Exit.isFailure(takeExit)).toBe(true)
    } finally {
      await rt.dispose()
    }
  })
})
