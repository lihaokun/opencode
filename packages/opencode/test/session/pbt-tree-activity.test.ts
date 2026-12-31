import { eq } from "drizzle-orm"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { Database } from "@opencode-ai/core/database/database"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { EventV2 } from "@opencode-ai/core/event"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTreeActivityEvent } from "@opencode-ai/schema/session-tree-activity-event"
import { describe, expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, ManagedRuntime, Scope, Stream } from "effect"
import FastCheck from "fast-check"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { InstanceRef } from "@/effect/instance-ref"
import { InstanceRegistry } from "@/effect/instance-registry"
import { InstanceState } from "@/effect/instance-state"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import { SessionTreeActivity } from "@/session/tree-activity"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([SessionTreeActivity.node, SessionProjector.node, Session.node, EventV2Bridge.node, Database.node]),
  ),
)

function makeDbLayer(dbFile: string) {
  return LayerNode.compile(
    LayerNode.group([SessionTreeActivity.node, EventV2Bridge.node, Database.node]),
    [[Database.node, Database.layerFromPath(dbFile)]],
  )
}

describe("PBT-1 & Benchmarks: SessionTreeActivity", () => {
  it.instance("PBT-1: multi-tree lease counts, messageID semantics, idempotent release, and zero leaks (seed 128129, 200 runs)", () =>
    Effect.gen(function* () {
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service

      type LeaseOp =
        | { readonly _tag: "acquire"; readonly rootIdx: number; readonly nodeIdx: number; readonly kind: "s1a_msg" | "s1a_nomsg" | "other" }
        | { readonly _tag: "release"; readonly handleIdx: number }
        | { readonly _tag: "double_release"; readonly handleIdx: number }

      const opArb: FastCheck.Arbitrary<LeaseOp> = FastCheck.oneof(
        FastCheck.record({
          _tag: FastCheck.constant("acquire" as const),
          rootIdx: FastCheck.integer({ min: 0, max: 3 }),
          nodeIdx: FastCheck.integer({ min: 0, max: 4 }),
          kind: FastCheck.constantFrom("s1a_msg" as const, "s1a_nomsg" as const, "other" as const),
        }),
        FastCheck.record({
          _tag: FastCheck.constant("release" as const),
          handleIdx: FastCheck.integer({ min: 0, max: 20 }),
        }),
        FastCheck.record({
          _tag: FastCheck.constant("double_release" as const),
          handleIdx: FastCheck.integer({ min: 0, max: 20 }),
        }),
      )

      let runSeq = 0
      FastCheck.assert(
        FastCheck.property(FastCheck.array(opArb, { minLength: 1, maxLength: 35 }), (ops) => {
          runSeq += 1
          const roots = [0, 1, 2, 3].map((i) => SessionID.make(`ses_pbt1_r${runSeq}_${i}`))
          const frames: Array<{
            readonly rootID: string
            readonly sessionID: string
            readonly active: number
            readonly hasMessageID: boolean
            readonly messageID?: string
          }> = []
          const off = events.onPublishedSync((ev) => {
            if (ev.type !== SessionTreeActivityEvent.Activity.type) return
            const d = ev.data as {
              readonly rootID: string
              readonly sessionID: string
              readonly active: number
              readonly messageID?: string
            }
            if (!roots.includes(d.rootID as SessionID)) return
            frames.push({
              rootID: d.rootID,
              sessionID: d.sessionID,
              active: d.active,
              hasMessageID: "messageID" in d,
              messageID: d.messageID,
            })
          })

          const expectedCounts = new Map<SessionID, number>()
          const activeHandles: Array<{
            readonly rootID: SessionID
            readonly sessionID: SessionID
            readonly handle: SessionTreeActivity.LeaseHandle
            released: boolean
          }> = []
          let msgCounter = 0

          try {
            for (const op of ops) {
              if (op._tag === "acquire") {
                const rootID = roots[op.rootIdx]!
                const sessionID =
                  op.nodeIdx === 0 ? rootID : SessionID.make(`ses_pbt1_n${runSeq}_${op.rootIdx}_${op.nodeIdx}`)
                const ancestors = op.nodeIdx === 0 ? [rootID] : [sessionID, rootID]
                const expectedMsg = op.kind === "s1a_msg" ? MessageID.make(`msg_pbt1_${runSeq}_${++msgCounter}`) : undefined
                const prevLen = frames.length
                const h = activity.tryAcquireSync(rootID, sessionID, {
                  ...(expectedMsg !== undefined ? { messageID: expectedMsg } : {}),
                  ancestors,
                })
                expect(h).toBeDefined()
                const nextCount = (expectedCounts.get(rootID) ?? 0) + 1
                expectedCounts.set(rootID, nextCount)
                activeHandles.push({ rootID, sessionID, handle: h!, released: false })
                expect(frames.length).toBe(prevLen + 1)
                const frame = frames[prevLen]!
                expect(frame.rootID).toBe(rootID)
                expect(frame.sessionID).toBe(sessionID)
                expect(frame.active).toBe(nextCount)
                if (expectedMsg !== undefined) {
                  expect(frame.hasMessageID).toBe(true)
                  expect(frame.messageID).toBe(expectedMsg)
                }
                if (expectedMsg === undefined) {
                  expect(frame.hasMessageID).toBe(false)
                }
                if (sessionID !== rootID) {
                  expect(activity.isActiveDescendantOf(sessionID, rootID)).toBe(true)
                  expect(activity.activeDescendantsOf(rootID)).toContain(sessionID)
                }
                continue
              }

              if (activeHandles.length === 0) continue
              const entry = activeHandles[op.handleIdx % activeHandles.length]!
              const wasReleased = entry.released
              const prevLen = frames.length
              entry.handle.release()
              if (wasReleased) {
                expect(frames.length).toBe(prevLen)
              }
              if (!wasReleased) {
                entry.released = true
                const nextCount = (expectedCounts.get(entry.rootID) ?? 1) - 1
                if (nextCount === 0) expectedCounts.delete(entry.rootID)
                if (nextCount > 0) expectedCounts.set(entry.rootID, nextCount)
                expect(frames.length).toBe(prevLen + 1)
                expect(frames[prevLen]!.rootID).toBe(entry.rootID)
                expect(frames[prevLen]!.sessionID).toBe(entry.sessionID)
                expect(frames[prevLen]!.active).toBe(nextCount)
                expect(frames[prevLen]!.hasMessageID).toBe(false)
              }
              if (op._tag === "double_release") {
                const afterFirst = frames.length
                entry.handle.release()
                expect(frames.length).toBe(afterFirst)
              }
            }

            for (const entry of activeHandles) {
              if (!entry.released) {
                const prevLen = frames.length
                entry.handle.release()
                entry.released = true
                const nextCount = (expectedCounts.get(entry.rootID) ?? 1) - 1
                if (nextCount === 0) expectedCounts.delete(entry.rootID)
                if (nextCount > 0) expectedCounts.set(entry.rootID, nextCount)
                expect(frames.length).toBe(prevLen + 1)
                expect(frames[prevLen]!.rootID).toBe(entry.rootID)
                expect(frames[prevLen]!.sessionID).toBe(entry.sessionID)
                expect(frames[prevLen]!.active).toBe(nextCount)
                expect(frames[prevLen]!.hasMessageID).toBe(false)
              }
            }

            for (const rootID of roots) {
              expect(Effect.runSync(activity.activeCount(rootID))).toBe(0)
              expect(activity.activeDescendantsOf(rootID)).toEqual([])
            }
          } finally {
            for (const entry of activeHandles) {
              if (!entry.released) {
                entry.handle.release()
                entry.released = true
              }
            }
            off()
          }
        }),
        { seed: 128129, numRuns: 200 },
      )

      const diag = activity.diagnostics()
      expect(diag.activeRootCount).toBe(0)
    }),
  )

  test("same-DB dual runtimes share counts, :memory: isolates, overlapping ancestry upgrades, rollback on publish throw, and shutdown rejects late acquires", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tree-activity-pbt1-"))
    const dbFile = path.join(tmpDir, "shared.db")
    let rtA: ReturnType<typeof ManagedRuntime.make<SessionTreeActivity.Service | EventV2Bridge.Service, never>> | undefined
    let rtB: ReturnType<typeof ManagedRuntime.make<SessionTreeActivity.Service | EventV2Bridge.Service, never>> | undefined
    let rtMem: ReturnType<typeof ManagedRuntime.make<SessionTreeActivity.Service | EventV2Bridge.Service, never>> | undefined
    let offA: (() => void) | undefined
    let offB: (() => void) | undefined
    let rtADisposed = false
    let rtBDisposed = false
    let rtMemDisposed = false

    try {
      rtA = ManagedRuntime.make(makeDbLayer(dbFile))
      rtB = ManagedRuntime.make(makeDbLayer(dbFile))
      rtMem = ManagedRuntime.make(makeDbLayer(":memory:"))
      const [actA, evA] = await rtA.runPromise(Effect.all([SessionTreeActivity.Service, EventV2Bridge.Service]))
      const [actB, evB] = await rtB.runPromise(Effect.all([SessionTreeActivity.Service, EventV2Bridge.Service]))
      const [actM] = await rtMem.runPromise(Effect.all([SessionTreeActivity.Service]))

      const root = SessionID.make("ses_shared_root")
      const child = SessionID.make("ses_shared_child")
      const seqA: number[] = []
      const seqB: number[] = []
      offA = evA.onPublishedSync((e) => {
        if (e.type === SessionTreeActivityEvent.Activity.type) seqA.push((e.data as { active: number }).active)
      })
      offB = evB.onPublishedSync((e) => {
        if (e.type === SessionTreeActivityEvent.Activity.type) seqB.push((e.data as { active: number }).active)
      })

      const hA = actA.tryAcquireSync(root, root, { ancestors: [root] })!
      const hB = actB.tryAcquireSync(root, child, { ancestors: [child, root] })!
      const hM = actM.tryAcquireSync(root, root, { ancestors: [root] })!
      expect(await rtA.runPromise(actA.activeCount(root))).toBe(2)
      expect(await rtB.runPromise(actB.activeCount(root))).toBe(2)
      expect(await rtMem.runPromise(actM.activeCount(root))).toBe(1)
      expect(actA.isActiveDescendantOf(child, root)).toBe(true)
      expect(actB.activeDescendantsOf(root)).toEqual([child])

      hB.release()
      hA.release()
      hM.release()
      offA()
      offA = undefined
      offB()
      offB = undefined
      expect(seqA).toEqual([1, 2, 1, 0])
      expect(seqB).toEqual([1, 2, 1, 0])

      // Overlapping 3-level ancestry upgrade + rollback when publishSync throws
      const deepRoot = SessionID.make("ses_deep_root")
      const deepParent = SessionID.make("ses_deep_parent")
      const deepChild = SessionID.make("ses_deep_child")
      const cold = actA.tryAcquireSync(deepRoot, deepChild)!
      expect(actA.isActiveDescendantOf(deepChild, deepParent)).toBe(false)
      const full = actB.tryAcquireSync(deepRoot, deepChild, { ancestors: [deepChild, deepParent, deepRoot] })!
      expect(actA.isActiveDescendantOf(deepChild, deepParent)).toBe(true)
      cold.release()
      expect(actA.isActiveDescendantOf(deepChild, deepParent)).toBe(true)
      full.release()
      expect(actA.isActiveDescendantOf(deepChild, deepParent)).toBe(false)

      const origPublish = evB.publishSync
      const base = actA.tryAcquireSync(deepRoot, deepChild, { ancestors: [deepChild, deepRoot] })!
      try {
        ;(evB as { publishSync: typeof evB.publishSync }).publishSync = () => {
          throw new Error("boom-publish")
        }
        expect(() =>
          actB.tryAcquireSync(deepRoot, deepChild, { ancestors: [deepChild, deepParent, deepRoot] }),
        ).toThrow("boom-publish")
        expect(actA.isActiveDescendantOf(deepChild, deepParent)).toBe(false)
        expect(await rtA.runPromise(actA.activeCount(deepRoot))).toBe(1)
      } finally {
        ;(evB as { publishSync: typeof evB.publishSync }).publishSync = origPublish
        base.release()
      }

      const baselineShared = actA.diagnostics().sharedDomainCount - 2

      await rtA.dispose()
      rtADisposed = true
      expect(actA.isShuttingDown()).toBe(true)
      expect(actA.tryAcquireSync(root, root)).toBeUndefined()
      expect(() => actA.acquireSync(root, root)).toThrow()
      expect(actB.isShuttingDown()).toBe(false)
      const hB2 = actB.tryAcquireSync(root, root, { ancestors: [root] })
      expect(hB2).toBeDefined()
      hB2!.release()
      expect(await rtB.runPromise(actB.activeCount(root))).toBe(0)

      await rtB.dispose()
      rtBDisposed = true
      await rtMem.dispose()
      rtMemDisposed = true
      expect(actB.diagnostics().sharedDomainCount).toBe(baselineShared)
    } finally {
      offA?.()
      offB?.()
      const pending: Array<Promise<void>> = []
      if (rtA !== undefined && !rtADisposed) pending.push(rtA.dispose())
      if (rtB !== undefined && !rtBDisposed) pending.push(rtB.dispose())
      if (rtMem !== undefined && !rtMemDisposed) pending.push(rtMem.dispose())
      if (pending.length > 0) await Promise.allSettled(pending)
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it.instance("fails closed on dangling ancestor row and preserves validated rootID while a lease is active", () =>
    Effect.gen(function* () {
      const activity = yield* SessionTreeActivity.Service
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const events = yield* EventV2Bridge.Service

      const root = yield* sessions.create({ title: "live-root" })
      const parent = yield* sessions.create({ parentID: root.id, title: "live-parent" })
      const child = yield* sessions.create({ parentID: parent.id, title: "live-child" })

      // 1. Live active lease preserves validated rootID/ancestors even if DB parent row disappears mid-flight
      const resolved = yield* activity.resolveTree(child.id)
      expect(resolved.rootID).toBe(root.id)
      expect(resolved.ancestors).toEqual([child.id, parent.id, root.id])
      const lease = activity.tryAcquireSync(resolved.rootID, child.id, { ancestors: resolved.ancestors })!
      try {
        // Delete ancestor row directly from DB while child has an active lease
        yield* database.db.delete(SessionTable).where(eq(SessionTable.id, parent.id)).run().pipe(Effect.orDie)
        const duringLease = yield* activity.resolveTree(child.id)
        expect(duringLease.rootID).toBe(root.id)
        expect(duringLease.ancestors).toEqual([child.id, parent.id, root.id])
      } finally {
        lease.release()
      }

      // 1b. Deleting an ancestor evicts cached descendants from rootCache so cold resolve fails closed
      yield* events.publish(SessionV1.Event.Deleted, { sessionID: parent.id, info: parent })
      const postDeleteExit = yield* activity.resolveTree(child.id).pipe(Effect.exit)
      expect(Exit.isFailure(postDeleteExit)).toBe(true)
      if (Exit.isFailure(postDeleteExit)) {
        expect(String(Cause.squash(postDeleteExit.cause))).toContain("missing ancestor")
      }

      // 2. Cold resolve on a session whose parent_id points to a missing ancestor row MUST fail closed (die)
      //    instead of silently re-rooting activity onto the missing ancestor ID
      const orphanID = SessionID.make("ses_dangling_child")
      const missingAncestorID = SessionID.make("ses_missing_ancestor")
      yield* database.db
        .insert(SessionTable)
        .values({
          id: orphanID,
          project_id: root.projectID,
          parent_id: missingAncestorID,
          slug: "dangling-child",
          directory: root.directory,
          title: "dangling-child",
          version: "1",
          time_created: Date.now(),
          time_updated: Date.now(),
        })
        .run()
        .pipe(Effect.orDie)

      const exit = yield* activity.resolveTree(orphanID).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const msg = String(Cause.squash(exit.cause))
        expect(msg).toContain("missing ancestor")
        expect(msg).toContain(missingAncestorID)
      }

      // 3. Descendant resolved through a live pinned ancestor MUST NOT cache a deleted root permanently
      const liveRoot2 = yield* sessions.create({ title: "pin-root-2" })
      const liveParent2 = yield* sessions.create({ parentID: liveRoot2.id, title: "pin-parent-2" })
      const liveChild2 = yield* sessions.create({ parentID: liveParent2.id, title: "pin-child-2" })
      const parentTree = yield* activity.resolveTree(liveParent2.id)
      const parentLease = activity.tryAcquireSync(parentTree.rootID, liveParent2.id, {
        ancestors: parentTree.ancestors,
      })!
      try {
        yield* database.db.delete(SessionTable).where(eq(SessionTable.id, liveRoot2.id)).run().pipe(Effect.orDie)
        yield* events.publish(SessionV1.Event.Deleted, { sessionID: liveRoot2.id, info: liveRoot2 })
        // While parent holds a live lease, resolving child succeeds through pinned live ancestor
        const duringPin = yield* activity.resolveTree(liveChild2.id)
        expect(duringPin.rootID).toBe(liveRoot2.id)
      } finally {
        parentLease.release()
      }
      // Once parent lease releases, child must NOT serve a stale cached deleted root
      const afterUnpin = yield* activity.resolveTree(liveChild2.id).pipe(Effect.exit)
      expect(Exit.isFailure(afterUnpin)).toBe(true)
      if (Exit.isFailure(afterUnpin)) {
        expect(String(Cause.squash(afterUnpin.cause))).toContain("missing ancestor")
      }

      // 4. MAX_PARENT_HOPS (1024) enforced identically on both cold walks and cached suffix concatenations
      const now = Date.now()
      const chainIds: SessionID[] = []
      const rows: Array<{
        id: SessionID
        project_id: typeof root.projectID
        parent_id: SessionID | null
        slug: string
        directory: string
        title: string
        version: string
        time_created: number
        time_updated: number
      }> = []
      for (let i = 0; i < 1_025; i++) {
        const id = SessionID.make(`ses_depth_${i}`)
        chainIds.push(id)
        rows.push({
          id,
          project_id: root.projectID,
          parent_id: i === 0 ? null : chainIds[i - 1]!,
          slug: `depth-${i}`,
          directory: root.directory,
          title: `depth-${i}`,
          version: "1",
          time_created: now,
          time_updated: now,
        })
      }
      yield* database.db.insert(SessionTable).values(rows).run().pipe(Effect.orDie)
      // Cold walk on node 1024 (1025 sessions total) fails closed
      const coldOver = yield* activity.resolveTree(chainIds[1_024]!).pipe(Effect.exit)
      expect(Exit.isFailure(coldOver)).toBe(true)
      if (Exit.isFailure(coldOver)) {
        expect(String(Cause.squash(coldOver.cause))).toContain("exceeded maximum ancestry depth")
      }
      // Warm cache on node 1023 (1024 sessions total = exact limit), then resolve node 1024 via cached suffix
      const atLimit = yield* activity.resolveTree(chainIds[1_023]!)
      expect(atLimit.rootID).toBe(chainIds[0])
      expect(atLimit.ancestors).toHaveLength(1_024)
      const cachedOver = yield* activity.resolveTree(chainIds[1_024]!).pipe(Effect.exit)
      expect(Exit.isFailure(cachedOver)).toBe(true)
      if (Exit.isFailure(cachedOver)) {
        expect(String(Cause.squash(cachedOver.cause))).toContain("exceeded maximum ancestry depth")
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("P-Bench-1: 10,000 synchronous tryAcquireSync + release cycles complete in < 200ms", () =>
    Effect.gen(function* () {
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const rootID = SessionID.make("ses_bench1_root")
      let seen = 0
      const off = events.onPublishedSync((e) => {
        if (e.type === SessionTreeActivityEvent.Activity.type) seen += 1
      })
      try {
        for (let i = 0; i < 100; i++) {
          activity.tryAcquireSync(rootID, rootID, { ancestors: [rootID] })?.release()
        }
        seen = 0
        const t0 = performance.now()
        for (let i = 0; i < 10_000; i++) {
          const h = activity.tryAcquireSync(rootID, rootID, { ancestors: [rootID] })
          h!.release()
        }
        const elapsed = performance.now() - t0
        expect(seen).toBe(20_000)
        expect(activity.diagnostics().activeRootCount).toBe(0)
        expect(elapsed).toBeLessThan(200)
      } finally {
        off()
      }
    }),
  )

  it.instance("P-Bench-2: 10,000 cached resolveRoot hits on depth-8 tree complete in < 100ms", () =>
    Effect.gen(function* () {
      const activity = yield* SessionTreeActivity.Service
      const sessions = yield* Session.Service

      let prev = yield* sessions.create({ title: "depth-0" })
      const rootID = prev.id
      for (let d = 1; d <= 8; d++) {
        prev = yield* sessions.create({ parentID: prev.id, title: `depth-${d}` })
      }
      const leafID = prev.id

      expect(yield* activity.resolveRoot(leafID)).toBe(rootID)

      const t0 = performance.now()
      for (let i = 0; i < 10_000; i++) {
        const r = yield* activity.resolveRoot(leafID)
        if (r !== rootID) throw new Error(`unexpected root ${r}`)
      }
      const elapsed = performance.now() - t0
      expect(activity.diagnostics().rootCacheSize).toBeLessThanOrEqual(4_096)
      expect(elapsed).toBeLessThan(100)
    }),
  )

  it.live("awaitAllDrains breaks reentrant shutdown cycles cleanly and rejects late beginGeneration and startDrain once shutdown closes", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const genScope = yield* Scope.make("parallel")
        const gen = yield* activity.beginGeneration("reentrant-shutdown").pipe(Scope.provide(genScope))
        const jobs = yield* BackgroundJob.makeWith().pipe(Scope.provide(gen.scope))

        const jobStarted = yield* Deferred.make<void>()
        let reentrantDrainCompleted = false

        // A running job whose interruption finalizer calls activity.awaitAllDrains() must NOT deadlock shutdown!
        yield* jobs.start({
          id: "job_reentrant_shutdown",
          type: "shell",
          run: Deferred.succeed(jobStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              activity.awaitAllDrains().pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    reentrantDrainCompleted = true
                  }),
                ),
              ),
            ),
            Effect.as("never"),
          ),
        })
        yield* Deferred.await(jobStarted).pipe(Effect.timeout("1 second"))

        // Calling awaitAllDrains inside an active SQL transaction must fail BEFORE flipping shuttingDown
        const txExit = yield* DrainGuard.trackSqlTransaction("tx-activity-shutdown", (bindBody) =>
          bindBody(activity.awaitAllDrains()),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(txExit)).toBe(true)
        expect(activity.isShuttingDown()).toBe(false)

        // Normal shutdown drains the job and breaks the reentrant awaitAllDrains cycle cleanly
        yield* activity.awaitAllDrains().pipe(Effect.timeout("2 seconds"))
        expect(reentrantDrainCompleted).toBe(true)
        expect(activity.isShuttingDown()).toBe(true)

        // Late startDrain after drain phase closes returns false; late beginGeneration dies cleanly
        expect(gen.startDrain(Effect.void)).toBe(false)
        const lateGenExit = yield* Effect.scoped(activity.beginGeneration("late-after-shutdown")).pipe(Effect.exit)
        expect(Exit.isFailure(lateGenExit)).toBe(true)

        yield* Scope.close(genScope, Exit.void)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose())
      }
    }),
  )

  it.live("awaitAllDrains waits for an already-closing generation whose callerScope began closing before shutdown started", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const genScope = yield* Scope.make("parallel")
        const gen = yield* activity.beginGeneration("already-closing-gen").pipe(Scope.provide(genScope))

        const closeEntered = yield* Deferred.make<void>()
        const releaseClose = yield* Deferred.make<void>()
        let cleanupCompleted = false

        yield* Scope.addFinalizer(
          gen.scope,
          Effect.uninterruptible(
            Deferred.succeed(closeEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseClose)),
              Effect.andThen(
                Effect.sync(() => {
                  cleanupCompleted = true
                }),
              ),
            ),
          ),
        )

        const callerCloseFiber = yield* Scope.close(genScope, Exit.void).pipe(Effect.forkChild)
        yield* Deferred.await(closeEntered).pipe(Effect.timeout("1 second"))

        // Shutdown starts AFTER callerScope began closing and deleted gen from generations:
        // awaitAllDrains must NOT resolve until the in-flight generation closure finishes.
        const shutdownDone = yield* Deferred.make<void>()
        const shutdownFiber = yield* activity
          .awaitAllDrains()
          .pipe(Effect.andThen(Deferred.succeed(shutdownDone, undefined)), Effect.forkChild)

        yield* Effect.sleep("20 millis")
        expect(Deferred.isDoneUnsafe(shutdownDone)).toBe(false)
        expect(cleanupCompleted).toBe(false)

        yield* Deferred.succeed(releaseClose, undefined)
        yield* Fiber.join(callerCloseFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.join(shutdownFiber).pipe(Effect.timeout("2 seconds"))
        expect(cleanupCompleted).toBe(true)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose())
      }
    }),
  )

  it.live("directory disposal propagates entry.disposeOwner so an interrupted worker calling awaitAllDrains breaks the cycle without deadlock", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const genScope = yield* Scope.make("parallel")
        const gen = yield* activity.beginGeneration("dir-disposal-cycle").pipe(Scope.provide(genScope))
        const dir = `/tmp/tree-activity-dir-disposal-cycle-${Date.now()}`

        const state = yield* InstanceState.makeSync(
          (_ctx, entryScope) => BackgroundJob.makeWith().pipe(Scope.provide(entryScope)),
          { startDrain: gen.startDrain, onPendingDrain: gen.trackPendingDrain },
        ).pipe(Scope.provide(gen.scope))

        const fakeCtx = {
          directory: dir,
          worktree: dir,
          project: { id: "global", worktree: dir, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]
        const jobs = yield* state.get({ forAdmission: true }).pipe(Effect.provideService(InstanceRef, fakeCtx))
        expect(jobs).toBeDefined()

        const jobStarted = yield* Deferred.make<void>()
        const workerShutdownReturned = yield* Deferred.make<void>()
        const releaseWorkerCleanup = yield* Deferred.make<void>()
        let workerCleanupFinished = false
        yield* jobs!.start({
          id: "job_dir_disposal_cycle",
          type: "shell",
          run: Deferred.succeed(jobStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                yield* activity.awaitAllDrains()
                yield* Deferred.succeed(workerShutdownReturned, undefined)
                yield* Deferred.await(releaseWorkerCleanup)
                workerCleanupFinished = true
              }),
            ),
            Effect.as("never"),
          ),
        })
        yield* Deferred.await(jobStarted).pipe(Effect.timeout("1 second"))

        // Trigger directory disposal first: entryScope closes under entry.disposeOwner -> job.lc,
        // so when the interrupted job worker calls activity.awaitAllDrains() (adding job.lc ->
        // shutdownDrainOwner), disposeAllEntries -> closeEntry detects the cycle cleanly AND records
        // the unfinished entry closure so a subsequent non-cyclic awaitAllDrains() caller still waits!
        const dirDisposeFiber = yield* Effect.promise(() => InstanceRegistry.disposeInstance(dir)).pipe(Effect.forkChild)
        yield* Deferred.await(workerShutdownReturned).pipe(Effect.timeout("2 seconds"))

        const nonCyclicShutdownDone = yield* Deferred.make<void>()
        const nonCyclicShutdownFiber = yield* activity
          .awaitAllDrains()
          .pipe(Effect.andThen(Deferred.succeed(nonCyclicShutdownDone, undefined)), Effect.forkChild)

        yield* Effect.sleep("20 millis")
        expect(Deferred.isDoneUnsafe(nonCyclicShutdownDone)).toBe(false)
        expect(workerCleanupFinished).toBe(false)
        expect(activity.diagnostics().pendingExternalDrainCount).toBeGreaterThanOrEqual(1)

        yield* Deferred.succeed(releaseWorkerCleanup, undefined)
        yield* Fiber.join(dirDisposeFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.join(nonCyclicShutdownFiber).pipe(Effect.timeout("2 seconds"))
        expect(workerCleanupFinished).toBe(true)
        expect(activity.diagnostics().pendingExternalDrainCount).toBe(0)

        yield* Scope.close(genScope, Exit.void).pipe(Effect.timeout("2 seconds"))
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose())
      }
    }),
  )

  it.live("cycle-exempt awaitAllDrains from a closing generation finalizer does not let subsequent non-cyclic awaitAllDrains return before cleanup finishes", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const genScope = yield* Scope.make("parallel")
        const gen = yield* activity.beginGeneration("cyclic-then-noncyclic-waiter").pipe(Scope.provide(genScope))

        const cyclicShutdownDone = yield* Deferred.make<void>()
        const releaseGenClose = yield* Deferred.make<void>()
        let genCleanupDone = false

        yield* Scope.addFinalizer(
          gen.scope,
          Effect.uninterruptible(
            Effect.gen(function* () {
              // Invoke awaitAllDrains from inside this independently closing generation's finalizer:
              // this caller is cyclic with gen.drainOwner, so it must break the cycle and return.
              yield* activity.awaitAllDrains()
              yield* Deferred.succeed(cyclicShutdownDone, undefined)
              // Keep generation cleanup blocked until released by the test
              yield* Deferred.await(releaseGenClose)
              genCleanupDone = true
            }),
          ),
        )

        const callerCloseFiber = yield* Scope.close(genScope, Exit.void).pipe(Effect.forkChild)
        yield* Deferred.await(cyclicShutdownDone).pipe(Effect.timeout("2 seconds"))

        // Now an unrelated (non-cyclic) caller calls awaitAllDrains() AFTER the primary cyclic
        // shutdown caller already resolved the shared gate: it MUST still wait for gen's cleanup!
        const nonCyclicDone = yield* Deferred.make<void>()
        const nonCyclicFiber = yield* activity
          .awaitAllDrains()
          .pipe(Effect.andThen(Deferred.succeed(nonCyclicDone, undefined)), Effect.forkChild)

        yield* Effect.sleep("20 millis")
        expect(Deferred.isDoneUnsafe(nonCyclicDone)).toBe(false)
        expect(genCleanupDone).toBe(false)

        yield* Deferred.succeed(releaseGenClose, undefined)
        yield* Fiber.join(callerCloseFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.join(nonCyclicFiber).pipe(Effect.timeout("2 seconds"))
        expect(genCleanupDone).toBe(true)
        expect(activity.diagnostics().pendingExternalDrainCount).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose())
      }
    }),
  )

  it.live("repeated InRunnerHook deleteIfEmpty does not leak pendingExternalDrains and producer-level cycle-skipped BackgroundJob disposal still blocks subsequent non-cyclic awaitAllDrains", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const genScope = yield* Scope.make("parallel")
        const gen = yield* activity.beginGeneration("leak-and-producer-cycle").pipe(Scope.provide(genScope))

        // 1) Repeated InRunnerHook deleteIfEmpty calls must untrack immediately on entry settlement (0 leak without shutdown)
        const dirHot = `/tmp/tree-activity-hot-delete-${Date.now()}`
        const hotState = yield* InstanceState.makeSync(
          () => Effect.succeed({ count: 0 }),
          { deferPostDrain: gen.registerPostDrain, onPendingDrain: gen.trackPendingDrain },
        ).pipe(Scope.provide(gen.scope))
        const hotCtx = {
          directory: dirHot,
          worktree: dirHot,
          project: { id: "global", worktree: dirHot, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]

        for (let i = 0; i < 10; i += 1) {
          yield* hotState.get({ forAdmission: true }).pipe(Effect.provideService(InstanceRef, hotCtx))
          yield* DrainGuard.withRunnerHook(hotState.deleteIfEmpty(() => true)).pipe(Effect.provideService(InstanceRef, hotCtx))
        }
        yield* Effect.sleep("20 millis")
        expect(activity.diagnostics().pendingExternalDrainCount).toBe(0)

        // 2) Producer-level cycle-skipped disposal: BackgroundJob worker calls awaitAllDrains() (creating
        // job.lc -> shutdown -> entry disposal -> job.lc). Entry disposal completes entry.closed while
        // job.lc is still blocked, forwarding (job.lc, job.lc.closed) to trackPendingDrain so a subsequent
        // non-cyclic awaitAllDrains() caller MUST still wait until job.lc finishes!
        const dirProd = `/tmp/tree-activity-prod-cycle-${Date.now()}`
        const prodState = yield* InstanceState.makeSync(
          (_ctx, entryScope) =>
            BackgroundJob.makeWith({ onPendingDrain: gen.trackPendingDrain }).pipe(Scope.provide(entryScope)),
          { startDrain: gen.startDrain, onPendingDrain: gen.trackPendingDrain },
        ).pipe(Scope.provide(gen.scope))
        const prodCtx = {
          directory: dirProd,
          worktree: dirProd,
          project: { id: "global", worktree: dirProd, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]
        const jobs = yield* prodState.get({ forAdmission: true }).pipe(Effect.provideService(InstanceRef, prodCtx))
        expect(jobs).toBeDefined()

        const jobShutdownReturned = yield* Deferred.make<void>()
        const releaseJob = yield* Deferred.make<void>()
        let jobCleanedUp = false
        yield* jobs!.start({
          id: "job_producer_cycle_shutdown",
          type: "shell",
          run: Effect.uninterruptible(
            Effect.gen(function* () {
              yield* activity.awaitAllDrains()
              yield* Deferred.succeed(jobShutdownReturned, undefined)
              yield* Deferred.await(releaseJob)
              jobCleanedUp = true
              return "done"
            }),
          ),
        })
        yield* Deferred.await(jobShutdownReturned).pipe(Effect.timeout("2 seconds"))

        // Independent non-cyclic caller calls awaitAllDrains() AFTER the cyclic primary caller resolved the gate:
        // must still block until job_producer_cycle_shutdown completes physical cleanup!
        const nonCyclicDone = yield* Deferred.make<void>()
        const nonCyclicFiber = yield* activity
          .awaitAllDrains()
          .pipe(Effect.andThen(Deferred.succeed(nonCyclicDone, undefined)), Effect.forkChild)

        yield* Effect.sleep("20 millis")
        expect(Deferred.isDoneUnsafe(nonCyclicDone)).toBe(false)
        expect(jobCleanedUp).toBe(false)
        expect(activity.diagnostics().pendingExternalDrainCount).toBeGreaterThanOrEqual(1)

        yield* Deferred.succeed(releaseJob, undefined)
        yield* Fiber.join(nonCyclicFiber).pipe(Effect.timeout("2 seconds"))
        expect(jobCleanedUp).toBe(true)
        expect(activity.diagnostics().pendingExternalDrainCount).toBe(0)

        yield* Scope.close(genScope, Exit.void).pipe(Effect.timeout("2 seconds"))
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose())
      }
    }),
  )

  it.live("BackgroundJob finalizer calling InstanceRegistry.disposeInstance for its own directory breaks cycle cleanly and preserves pending drain for non-cyclic awaitAllDrains", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const genScope = yield* Scope.make("parallel")
        const gen = yield* activity.beginGeneration("job-finalizer-dispose-instance").pipe(Scope.provide(genScope))

        const dir = `/tmp/tree-activity-job-dispose-self-${Date.now()}`
        const jobState = yield* InstanceState.makeSync(
          (_ctx, entryScope) =>
            BackgroundJob.makeWith({ onPendingDrain: gen.trackPendingDrain }).pipe(Scope.provide(entryScope)),
          { startDrain: gen.startDrain, onPendingDrain: gen.trackPendingDrain },
        ).pipe(Scope.provide(gen.scope))
        const ctx = {
          directory: dir,
          worktree: dir,
          project: { id: "global", worktree: dir, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]
        const jobs = yield* jobState.get({ forAdmission: true }).pipe(Effect.provideService(InstanceRef, ctx))
        expect(jobs).toBeDefined()

        const disposeReturned = yield* Deferred.make<void>()
        const releaseJob = yield* Deferred.make<void>()
        let jobFinished = false

        yield* jobs!.start({
          id: "job_dispose_own_dir",
          type: "shell",
          run: Effect.uninterruptible(
            Effect.gen(function* () {
              // Calling InstanceRegistry.disposeInstance(dir) from inside this directory's own job
              // must propagate ActiveDrainOwner across InstanceRegistry so closeLifecycle sees the cycle
              // and forwards (lc, lc.closed) to pendingExternalDrains instead of deadlocking.
              yield* Effect.promise(() => InstanceRegistry.disposeInstance(dir))
              yield* Deferred.succeed(disposeReturned, undefined)
              yield* Deferred.await(releaseJob)
              jobFinished = true
              return "done"
            }),
          ),
        })

        yield* Deferred.await(disposeReturned).pipe(Effect.timeout("2 seconds"))
        expect(activity.diagnostics().pendingExternalDrainCount).toBeGreaterThanOrEqual(1)

        // Independent non-cyclic shutdown caller must block until job_dispose_own_dir completes physical cleanup
        const shutdownDone = yield* Deferred.make<void>()
        const shutdownFiber = yield* activity
          .awaitAllDrains()
          .pipe(Effect.andThen(Deferred.succeed(shutdownDone, undefined)), Effect.forkChild)

        yield* Effect.sleep("20 millis")
        expect(Deferred.isDoneUnsafe(shutdownDone)).toBe(false)
        expect(jobFinished).toBe(false)

        yield* Deferred.succeed(releaseJob, undefined)
        yield* Fiber.join(shutdownFiber).pipe(Effect.timeout("2 seconds"))
        expect(jobFinished).toBe(true)
        expect(activity.diagnostics().pendingExternalDrainCount).toBe(0)

        yield* Scope.close(genScope, Exit.void).pipe(Effect.timeout("2 seconds"))
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose())
      }
    }),
  )

  it.live("independent generation callerScope close inside active SQL transaction rejects before mutating membership so subsequent awaitAllDrains still drains live producers", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const genScope = yield* Scope.make("parallel")
        const gen = yield* activity.beginGeneration("sql-tx-gen-close").pipe(Scope.provide(genScope))

        let entryClosed = 0
        const dir = `/tmp/tree-activity-gen-sql-tx-${Date.now()}`
        const syncState = yield* InstanceState.makeSync(
          (_ctx, entryScope) =>
            Effect.gen(function* () {
              yield* Scope.addFinalizer(
                entryScope,
                Effect.sync(() => {
                  entryClosed += 1
                }),
              )
              return { ok: true }
            }),
          { startDrain: gen.startDrain, onPendingDrain: gen.trackPendingDrain },
        ).pipe(Scope.provide(gen.scope))
        const ctx = {
          directory: dir,
          worktree: dir,
          project: { id: "global", worktree: dir, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]
        expect(yield* syncState.get({ forAdmission: true }).pipe(Effect.provideService(InstanceRef, ctx))).toBeDefined()

        // Closing callerScope inside an active SQL transaction must reject BEFORE removing `rec` from
        // `generations` or closing `gen.scope`, leaving the producer intact for subsequent shutdown.
        const txExit = yield* DrainGuard.trackSqlTransaction("tx-gen-close", (bindBody) =>
          bindBody(Scope.close(genScope, Exit.void)),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(txExit)).toBe(true)
        expect(entryClosed).toBe(0)

        // Subsequent awaitAllDrains outside the SQL transaction must still see `gen` and drain its producer!
        yield* activity.awaitAllDrains().pipe(Effect.timeout("2 seconds"))
        expect(entryClosed).toBe(1)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose())
      }
    }),
  )

  it.live("beginGeneration rejects inside active SQL transaction and awaitAllDrains propagates generation Scope.close failures while completing sibling cleanup", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const txScope = yield* Scope.make("parallel")
        // 1) beginGeneration must fail closed inside an active SQL transaction before mutating `generations`
        const txBeginExit = yield* DrainGuard.trackSqlTransaction("tx-begin-gen", (bindBody) =>
          bindBody(activity.beginGeneration("rejected-in-tx").pipe(Scope.provide(txScope))),
        ).pipe(Effect.exit)
        expect(Exit.isFailure(txBeginExit)).toBe(true)
        yield* Scope.close(txScope, Exit.void)

        // 2) Defective producer finalizer in gen1 must propagate through awaitAllDrains to BOTH primary
        // and concurrent/subsequent callers while sibling gen2 cleanup and postDrains still complete.
        const g1Scope = yield* Scope.make("parallel")
        const g2Scope = yield* Scope.make("parallel")
        const gen1 = yield* activity.beginGeneration("failing-gen").pipe(Scope.provide(g1Scope))
        const gen2 = yield* activity.beginGeneration("healthy-sibling-gen").pipe(Scope.provide(g2Scope))

        let siblingClosed = false
        let postDrainRan = false
        gen2.registerPostDrain(() =>
          Effect.sync(() => {
            postDrainRan = true
          }),
        )
        yield* Scope.addFinalizer(
          gen1.scope,
          Effect.die(new Error("generation-finalizer-boom")),
        )
        yield* Scope.addFinalizer(
          gen2.scope,
          Effect.sync(() => {
            siblingClosed = true
          }),
        )

        const primaryExit = yield* activity.awaitAllDrains().pipe(Effect.exit)
        const secondExit = yield* activity.awaitAllDrains().pipe(Effect.exit)
        const hookExit = yield* DrainGuard.withRunnerHook(activity.awaitAllDrains()).pipe(Effect.exit)
        expect(siblingClosed).toBe(true)
        expect(postDrainRan).toBe(true)
        expect(Exit.isFailure(primaryExit)).toBe(true)
        expect(Exit.isFailure(secondExit)).toBe(true)
        expect(Exit.isFailure(hookExit)).toBe(true)
        if (Exit.isFailure(primaryExit)) expect(String(primaryExit.cause)).toContain("generation-finalizer-boom")
        if (Exit.isFailure(secondExit)) expect(String(secondExit.cause)).toContain("generation-finalizer-boom")
        if (Exit.isFailure(hookExit)) expect(String(hookExit.cause)).toContain("generation-finalizer-boom")

        yield* Scope.close(g1Scope, Exit.void).pipe(Effect.ignore)
        yield* Scope.close(g2Scope, Exit.void).pipe(Effect.ignore)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose().catch(() => {}))
      }
    }),
  )

  it.live("retiring cycle-exempt lease delivers active-zero transition to replacement runtime EventV2 domain and allBounded stream", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "fcode-retire-evt-")))
      const dbFile = path.join(tmpDir, "shared.db")
      const rt1 = ManagedRuntime.make(makeDbLayer(dbFile))
      let rt2: ManagedRuntime.ManagedRuntime<SessionTreeActivity.Service | EventV2Bridge.Service | Database.Service, never> | undefined
      let lease: SessionTreeActivity.LeaseHandle | undefined
      try {
        const act1 = yield* Effect.promise(() => rt1.runPromise(SessionTreeActivity.Service))
        const rootID = SessionID.make("ses_retire_zero_root")
        lease = act1.acquireSync(rootID, rootID)
        expect(yield* act1.activeCount(rootID)).toBe(1)

        // Dispose rt1 while lease remains physically live (simulating cycle-exempt retiring teardown);
        // EventV2 domain 1 closes while SharedActivityDomain stays alive via totalActiveLeases.
        yield* Effect.promise(() => rt1.dispose())

        // Open replacement rt2 against the same SQLite DB: inherits activeCount === 1 with fresh EventV2 domain 2.
        const replacement = ManagedRuntime.make(makeDbLayer(dbFile))
        rt2 = replacement
        const act2 = yield* Effect.promise(() => replacement.runPromise(SessionTreeActivity.Service))
        const ev2 = yield* Effect.promise(() => replacement.runPromise(EventV2Bridge.Service))
        expect(yield* act2.activeCount(rootID)).toBe(1)

        const syncZero = yield* Deferred.make<{ readonly rootID: string; readonly active: number }>()
        const boundedZero = yield* Deferred.make<{ readonly rootID: string; readonly active: number }>()
        const offSync = ev2.listenSync((ev) => {
          if (ev.type !== SessionTreeActivityEvent.Activity.type) return
          const d = ev.data as { readonly rootID: string; readonly active: number }
          if (d.rootID === rootID && d.active === 0) Deferred.doneUnsafe(syncZero, Exit.succeed(d))
        })

        const subScope = yield* Scope.make("parallel")
        const boundedStream = yield* EventV2.allBounded(ev2, 16).pipe(Scope.provide(subScope))
        const boundedFiber = yield* Stream.runForEach(boundedStream, (ev) =>
          Effect.sync(() => {
            if (ev.type !== SessionTreeActivityEvent.Activity.type) return
            const d = ev.data as { readonly rootID: string; readonly active: number }
            if (d.rootID === rootID && d.active === 0) Deferred.doneUnsafe(boundedZero, Exit.succeed(d))
          }),
        ).pipe(Effect.forkChild)

        try {
          // Release rt1's retiring lease: must route active: 0 into rt2's live EventV2 domain & allBounded stream
          lease.release()
          lease = undefined

          const gotSync = yield* Deferred.await(syncZero).pipe(Effect.timeout("2 seconds"))
          const gotBounded = yield* Deferred.await(boundedZero).pipe(Effect.timeout("2 seconds"))
          expect(gotSync).toMatchObject({ rootID, active: 0 })
          expect(gotBounded).toMatchObject({ rootID, active: 0 })
          expect(yield* act2.activeCount(rootID)).toBe(0)
        } finally {
          offSync()
          yield* Scope.close(subScope, Exit.void).pipe(Effect.ignore)
          yield* Fiber.interrupt(boundedFiber).pipe(Effect.ignore)
        }
      } finally {
        lease?.release()
        const toDispose = rt2
        if (toDispose !== undefined) yield* Effect.promise(() => toDispose.dispose().catch(() => {}))
        yield* Effect.promise(() => rt1.dispose().catch(() => {}))
        yield* Effect.promise(() => fs.rm(tmpDir, { recursive: true, force: true }))
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("concurrent closing generation failure propagates through awaitAllDrains and drainAllPromise to primary, subsequent, and hook callers", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      const enteredClose = yield* Deferred.make<void>()
      const releaseClose = yield* Deferred.make<void>()
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const g1Scope = yield* Scope.make("parallel")
        const g2Scope = yield* Scope.make("parallel")
        const gen1 = yield* activity.beginGeneration("concurrent-failing-gen").pipe(Scope.provide(g1Scope))
        const gen2 = yield* activity.beginGeneration("concurrent-healthy-sibling").pipe(Scope.provide(g2Scope))

        let siblingClosed = false
        let postDrainRan = false
        gen1.registerPostDrain(() =>
          Effect.sync(() => {
            postDrainRan = true
          }),
        )
        yield* Scope.addFinalizer(
          gen1.scope,
          Effect.gen(function* () {
            yield* Deferred.succeed(enteredClose, undefined)
            yield* Deferred.await(releaseClose)
            return yield* Effect.die(new Error("concurrent-gen-close-boom"))
          }),
        )
        yield* Scope.addFinalizer(
          gen2.scope,
          Effect.sync(() => {
            siblingClosed = true
          }),
        )

        // Start closing g1Scope first so gen1 moves into closingGenerations and blocks on releaseClose
        const g1CloseFiber = yield* Scope.close(g1Scope, Exit.void).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(enteredClose).pipe(Effect.timeout("2 seconds"))

        // Start concurrent awaitAllDrains while gen1 is closing
        const primaryFiber = yield* activity.awaitAllDrains().pipe(Effect.exit, Effect.forkChild)
        yield* Effect.sleep("15 millis")

        // Release gen1's failing finalizer
        yield* Deferred.succeed(releaseClose, undefined)

        const g1Exit = yield* Fiber.join(g1CloseFiber).pipe(Effect.timeout("2 seconds"))
        const primaryExit = yield* Fiber.join(primaryFiber).pipe(Effect.timeout("2 seconds"))
        const secondExit = yield* activity.awaitAllDrains().pipe(Effect.exit)
        const hookExit = yield* DrainGuard.withRunnerHook(activity.awaitAllDrains()).pipe(Effect.exit)

        expect(siblingClosed).toBe(true)
        expect(postDrainRan).toBe(true)
        expect(Exit.isFailure(g1Exit)).toBe(true)
        expect(Exit.isFailure(primaryExit)).toBe(true)
        expect(Exit.isFailure(secondExit)).toBe(true)
        expect(Exit.isFailure(hookExit)).toBe(true)
        if (Exit.isFailure(primaryExit)) expect(String(primaryExit.cause)).toContain("concurrent-gen-close-boom")
        if (Exit.isFailure(secondExit)) expect(String(secondExit.cause)).toContain("concurrent-gen-close-boom")
        if (Exit.isFailure(hookExit)) expect(String(hookExit.cause)).toContain("concurrent-gen-close-boom")

        yield* Scope.close(g2Scope, Exit.void).pipe(Effect.ignore)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Deferred.succeed(releaseClose, undefined).pipe(Effect.ignore)
        yield* Effect.promise(() => rt.dispose().catch(() => {}))
      }
    }),
  )

  it.live("concurrent closing generation that fails and removes itself while a slow sibling generation closes still propagates failure through awaitAllDrains", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      const g1Entered = yield* Deferred.make<void>()
      const releaseG1 = yield* Deferred.make<void>()
      const g2Entered = yield* Deferred.make<void>()
      const releaseG2 = yield* Deferred.make<void>()
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const g1Scope = yield* Scope.make("parallel")
        const g2Scope = yield* Scope.make("parallel")
        const gen1 = yield* activity.beginGeneration("fast-failing-closing-gen").pipe(Scope.provide(g1Scope))
        const gen2 = yield* activity.beginGeneration("slow-healthy-sibling-gen").pipe(Scope.provide(g2Scope))

        let g2Closed = false
        yield* Scope.addFinalizer(
          gen1.scope,
          Effect.gen(function* () {
            yield* Deferred.succeed(g1Entered, undefined)
            yield* Deferred.await(releaseG1)
            return yield* Effect.die(new Error("fast-closing-gen-boom"))
          }),
        )
        yield* Scope.addFinalizer(
          gen2.scope,
          Effect.gen(function* () {
            yield* Deferred.succeed(g2Entered, undefined)
            yield* Deferred.await(releaseG2)
            g2Closed = true
          }),
        )

        // 1) Move gen1 into closingGenerations and pause inside Scope.close(gen1.scope)
        const g1CloseFiber = yield* Scope.close(g1Scope, Exit.void).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(g1Entered).pipe(Effect.timeout("2 seconds"))

        // 2) Start awaitAllDrains(): it snapshots closingGenerations and blocks on slow sibling gen2
        const primaryFiber = yield* activity.awaitAllDrains().pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(g2Entered).pipe(Effect.timeout("2 seconds"))

        // 3) Let gen1 fail and completely finish & remove itself from closingGenerations BEFORE gen2 completes
        yield* Deferred.succeed(releaseG1, undefined)
        const g1Exit = yield* Fiber.join(g1CloseFiber).pipe(Effect.timeout("2 seconds"))
        expect(Exit.isFailure(g1Exit)).toBe(true)
        expect(g2Closed).toBe(false)

        // 4) Now let slow sibling gen2 finish cleanly
        yield* Deferred.succeed(releaseG2, undefined)
        const primaryExit = yield* Fiber.join(primaryFiber).pipe(Effect.timeout("2 seconds"))
        const secondExit = yield* activity.awaitAllDrains().pipe(Effect.exit)
        const hookExit = yield* DrainGuard.withRunnerHook(activity.awaitAllDrains()).pipe(Effect.exit)

        expect(g2Closed).toBe(true)
        expect(Exit.isFailure(primaryExit)).toBe(true)
        expect(Exit.isFailure(secondExit)).toBe(true)
        expect(Exit.isFailure(hookExit)).toBe(true)
        if (Exit.isFailure(primaryExit)) expect(String(primaryExit.cause)).toContain("fast-closing-gen-boom")
        if (Exit.isFailure(secondExit)) expect(String(secondExit.cause)).toContain("fast-closing-gen-boom")
        if (Exit.isFailure(hookExit)) expect(String(hookExit.cause)).toContain("fast-closing-gen-boom")

        yield* Scope.close(g2Scope, Exit.void).pipe(Effect.ignore)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Deferred.succeed(releaseG1, undefined).pipe(Effect.ignore)
        yield* Deferred.succeed(releaseG2, undefined).pipe(Effect.ignore)
        yield* Effect.promise(() => rt.dispose().catch(() => {}))
      }
    }),
  )

  it.live("cycle-exempt awaitAllDrains propagates both pre-shutdown closing failure during postDrain and late closing failure arriving during sibling postDrain", () =>
    Effect.gen(function* () {
      // Scenario A: gen1 fails Scope.close BEFORE shuttingDown, then its own postDrain invokes awaitAllDrains (self-cycle)
      const rtA = ManagedRuntime.make(makeDbLayer(":memory:"))
      try {
        const activity = yield* Effect.promise(() => rtA.runPromise(SessionTreeActivity.Service))
        const g1Scope = yield* Scope.make("parallel")
        const gen1 = yield* activity.beginGeneration("pre-shutdown-fail-postdrain-cycle").pipe(Scope.provide(g1Scope))
        let postDrainShutdownExit: Exit.Exit<void, never> | undefined
        gen1.registerPostDrain(() =>
          Effect.gen(function* () {
            postDrainShutdownExit = yield* activity.awaitAllDrains().pipe(Effect.exit)
          }),
        )
        yield* Scope.addFinalizer(gen1.scope, Effect.die(new Error("pre-shutdown-postdrain-boom")))

        const closeExit = yield* Scope.close(g1Scope, Exit.void).pipe(Effect.exit)
        expect(Exit.isFailure(closeExit)).toBe(true)
        expect(postDrainShutdownExit !== undefined && Exit.isFailure(postDrainShutdownExit)).toBe(true)
        if (postDrainShutdownExit !== undefined && Exit.isFailure(postDrainShutdownExit)) {
          expect(String(postDrainShutdownExit.cause)).toContain("pre-shutdown-postdrain-boom")
        }

        const subsequentExit = yield* activity.awaitAllDrains().pipe(Effect.exit)
        const hookExit = yield* DrainGuard.withRunnerHook(activity.awaitAllDrains()).pipe(Effect.exit)
        expect(Exit.isFailure(subsequentExit)).toBe(true)
        expect(Exit.isFailure(hookExit)).toBe(true)
        if (Exit.isFailure(subsequentExit)) expect(String(subsequentExit.cause)).toContain("pre-shutdown-postdrain-boom")
        if (Exit.isFailure(hookExit)) expect(String(hookExit.cause)).toContain("pre-shutdown-postdrain-boom")
      } finally {
        yield* Effect.promise(() => rtA.dispose().catch(() => {}))
      }

      // Scenario B: InRunnerHook primary awaitAllDrains skips pending gen1 on cycle, then gen1 fails while sibling gen2 postDrain runs
      const rtB = ManagedRuntime.make(makeDbLayer(":memory:"))
      const g1Entered = yield* Deferred.make<void>()
      const releaseG1 = yield* Deferred.make<void>()
      const g2PostEntered = yield* Deferred.make<void>()
      const releaseG2Post = yield* Deferred.make<void>()
      try {
        const activity = yield* Effect.promise(() => rtB.runPromise(SessionTreeActivity.Service))
        const g1Scope = yield* Scope.make("parallel")
        const g2Scope = yield* Scope.make("parallel")
        const gen1 = yield* activity.beginGeneration("late-fail-during-sibling-postdrain").pipe(Scope.provide(g1Scope))
        const gen2 = yield* activity.beginGeneration("sibling-postdrain-gen").pipe(Scope.provide(g2Scope))

        gen2.registerPostDrain(() =>
          Effect.gen(function* () {
            yield* Deferred.succeed(g2PostEntered, undefined)
            yield* Deferred.await(releaseG2Post)
          }),
        )
        yield* Scope.addFinalizer(
          gen1.scope,
          Effect.gen(function* () {
            yield* Deferred.succeed(g1Entered, undefined)
            yield* Deferred.await(releaseG1)
            return yield* Effect.die(new Error("late-sibling-postdrain-boom"))
          }),
        )

        const g1Fiber = yield* Scope.close(g1Scope, Exit.void).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(g1Entered).pipe(Effect.timeout("2 seconds"))

        const primaryFiber = yield* DrainGuard.withRunnerHook(activity.awaitAllDrains()).pipe(
          Effect.exit,
          Effect.forkChild,
        )
        yield* Deferred.await(g2PostEntered).pipe(Effect.timeout("2 seconds"))

        // Let gen1 fail while sibling gen2's postDrain is running inside primary awaitAllDrains
        yield* Deferred.succeed(releaseG1, undefined)
        const g1Exit = yield* Fiber.join(g1Fiber).pipe(Effect.timeout("2 seconds"))
        expect(Exit.isFailure(g1Exit)).toBe(true)

        // Release gen2 postDrain; primary, gate, and subsequent callers must all observe late-sibling-postdrain-boom
        yield* Deferred.succeed(releaseG2Post, undefined)
        const primaryExit = yield* Fiber.join(primaryFiber).pipe(Effect.timeout("2 seconds"))
        const secondExit = yield* activity.awaitAllDrains().pipe(Effect.exit)
        expect(Exit.isFailure(primaryExit)).toBe(true)
        expect(Exit.isFailure(secondExit)).toBe(true)
        if (Exit.isFailure(primaryExit)) expect(String(primaryExit.cause)).toContain("late-sibling-postdrain-boom")
        if (Exit.isFailure(secondExit)) expect(String(secondExit.cause)).toContain("late-sibling-postdrain-boom")

        yield* Scope.close(g2Scope, Exit.void).pipe(Effect.ignore)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Deferred.succeed(releaseG1, undefined).pipe(Effect.ignore)
        yield* Deferred.succeed(releaseG2Post, undefined).pipe(Effect.ignore)
        yield* Effect.promise(() => rtB.dispose().catch(() => {}))
      }
    }),
  )

  it.live("awaitAllDrains retains exclusive post-drain ownership when a generation callerScope closes after drainsClosed", () =>
    Effect.gen(function* () {
      const rt = ManagedRuntime.make(makeDbLayer(":memory:"))
      const g2PostEntered = yield* Deferred.make<void>()
      const releaseG2Post = yield* Deferred.make<void>()
      let g2PostStarted = 0
      let g2PostFinished = false
      let g2CloseFiber: Fiber.Fiber<void, never> | undefined
      try {
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const g1Scope = yield* Scope.make("parallel")
        const g2Scope = yield* Scope.make("parallel")
        const gen1 = yield* activity.beginGeneration("postdrain-race-trigger").pipe(Scope.provide(g1Scope))
        const gen2 = yield* activity.beginGeneration("postdrain-race-target").pipe(Scope.provide(g2Scope))

        // gen1's postDrain fires strictly after drainsClosed = true and closes gen2's callerScope
        // concurrently with awaitAllDrains() dispatching runPostDrains(gen2).
        gen1.registerPostDrain(() =>
          Effect.sync(() => {
            g2CloseFiber = Effect.runFork(Scope.close(g2Scope, Exit.void))
          }),
        )
        gen2.registerPostDrain(() =>
          Effect.gen(function* () {
            g2PostStarted += 1
            yield* Deferred.succeed(g2PostEntered, undefined)
            yield* Deferred.await(releaseG2Post)
            g2PostFinished = true
          }),
        )

        const primaryFiber = yield* activity.awaitAllDrains().pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(g2PostEntered).pipe(Effect.timeout("2 seconds"))
        yield* Effect.sleep("10 millis")

        // Shutdown barrier MUST still be suspended until gen2's postDrain finishes.
        expect(g2PostFinished).toBe(false)
        expect(primaryFiber.pollUnsafe()).toBeUndefined()

        yield* Deferred.succeed(releaseG2Post, undefined)
        const primaryExit = yield* Fiber.join(primaryFiber).pipe(Effect.timeout("2 seconds"))
        if (g2CloseFiber !== undefined) yield* Fiber.await(g2CloseFiber).pipe(Effect.timeout("2 seconds"))
        yield* Scope.close(g1Scope, Exit.void).pipe(Effect.ignore)

        expect(Exit.isSuccess(primaryExit)).toBe(true)
        expect(g2PostStarted).toBe(1)
        expect(g2PostFinished).toBe(true)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Deferred.succeed(releaseG2Post, undefined).pipe(Effect.ignore)
        yield* Effect.promise(() => rt.dispose().catch(() => {}))
      }
    }),
  )
})
