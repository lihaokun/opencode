import { describe, expect } from "bun:test"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { Cause, Deferred, Effect, Exit, Fiber, Scheduler, Scope, Stream, SynchronizedRef } from "effect"
import { it } from "./lib/effect"

describe("DrainGuard", () => {
  it.live("detects direct and transitive cycles in waiting graph and cleans up edges", () =>
    Effect.gen(function* () {
      const a: DrainGuard.DrainOwner = {}
      const b: DrainGuard.DrainOwner = {}
      const c: DrainGuard.DrainOwner = {}

      expect(DrainGuard.wouldCycle(a, a)).toBe(true)
      expect(DrainGuard.wouldCycle(a, b)).toBe(false)

      DrainGuard.addEdge(a, b)
      DrainGuard.addEdge(b, c)
      expect(DrainGuard.hasEdge(a, b)).toBe(true)
      expect(DrainGuard.wouldCycle(c, a)).toBe(true)
      expect(DrainGuard.wouldCycle(c, b)).toBe(true)
      expect(DrainGuard.wouldCycle(a, c)).toBe(false)

      DrainGuard.removeEdge(a, b)
      DrainGuard.removeEdge(b, c)
      expect(DrainGuard.hasEdge(a, b)).toBe(false)
      expect(DrainGuard.wouldCycle(c, a)).toBe(false)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("runDrain returns Drained on acyclic wait and Cycle on self/mutual cycles without leaking edges", () =>
    Effect.gen(function* () {
      const a: DrainGuard.DrainOwner = {}
      const b: DrainGuard.DrainOwner = {}

      const selfCycle = yield* DrainGuard.runDrain(a, {
        drain: Effect.succeed("should-not-run"),
        onCycle: Effect.succeed("self-cycle"),
      }).pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, a))
      expect(selfCycle).toEqual({ drained: false, value: "self-cycle" })

      const inHookCycle = yield* DrainGuard.withRunnerHook(
        DrainGuard.runDrain(b, {
          drain: Effect.succeed("should-not-run"),
          onCycle: Effect.succeed("hook-cycle"),
        }),
      )
      expect(inHookCycle).toEqual({ drained: false, value: "hook-cycle" })

      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const f1 = yield* DrainGuard.runDrain(b, {
        drain: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as("drained-b")),
        onCycle: Effect.succeed("unexpected"),
      }).pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, a), Effect.forkChild)

      yield* Deferred.await(entered)
      expect(DrainGuard.hasEdge(a, b)).toBe(true)

      const mutual = yield* DrainGuard.runDrain(a, {
        drain: Effect.succeed("deadlock"),
        onCycle: Effect.succeed("mutual-cycle"),
      }).pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, b))
      expect(mutual).toEqual({ drained: false, value: "mutual-cycle" })

      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(f1)).toEqual({ drained: true, value: "drained-b" })
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("tracks nested SQL transactions and rejects guarded operations inside active transactions", () =>
    Effect.gen(function* () {
      const txKey = `${DrainGuard.SQL_TX_PREFIX}test-db`
      expect(yield* DrainGuard.hasAmbientSqlTransaction).toBe(false)

      const innerExit = yield* DrainGuard.trackSqlTransaction(txKey, (bindBody) =>
        bindBody(
          Effect.gen(function* () {
            expect(yield* DrainGuard.hasAmbientSqlTransaction).toBe(true)
            const nested = yield* DrainGuard.trackSqlTransaction(txKey, (bindInner) =>
              bindInner(DrainGuard.hasAmbientSqlTransaction),
            )
            expect(nested).toBe(true)
            // After nested savepoint exits, outer transaction remains active
            expect(yield* DrainGuard.hasAmbientSqlTransaction).toBe(true)
            return yield* Effect.exit(DrainGuard.assertNotInSqlTransaction("test-op"))
          }),
        ),
      )
      expect(Exit.isFailure(innerExit)).toBe(true)
      expect(yield* DrainGuard.hasAmbientSqlTransaction).toBe(false)
      yield* DrainGuard.assertNotInSqlTransaction("test-op")
    }),
  )

  it.live("classifies handled business errors separately from unhandled defects and external interrupts", () =>
    Effect.gen(function* () {
      const handled = new Error("expected business error")
      const unhandled = new Error("unexpected infrastructure defect")
      DrainGuard.markHandledBusinessError(handled)

      expect(DrainGuard.hasUnhandledDefect(Cause.die(handled))).toBe(false)
      expect(DrainGuard.hasUnhandledFailureOrDefect(Cause.fail(handled))).toBe(false)
      expect(DrainGuard.hasUnhandledDefect(Cause.die(unhandled))).toBe(true)
      expect(DrainGuard.hasUnhandledFailureOrDefect(Cause.fail(unhandled))).toBe(true)
      expect(DrainGuard.hasUnhandledDefect(Cause.combine(Cause.fail(handled), Cause.die(unhandled)))).toBe(true)

      expect(DrainGuard.hasExternalInterrupt(Cause.interrupt(42), 42)).toBe(false)
      expect(DrainGuard.hasExternalInterrupt(Cause.interrupt(99), 42)).toBe(true)
      expect(DrainGuard.hasExternalInterrupt(Cause.interrupt(99))).toBe(true)
    }),
  )

  it.live("makeBoundedSyncChannel preserves FIFO order, wakes asynchronously, and fails closed on overflow", () =>
    Effect.gen(function* () {
      const ch = DrainGuard.makeSyncChannel<number>()
      ch.offer(1)
      ch.offer(2)
      ch.offer(3)
      ch.end()
      const items = yield* Stream.runCollect(ch.toStream())
      expect(Array.from(items)).toEqual([1, 2, 3])

      let overflowSeen = false
      const bounded = DrainGuard.makeBoundedSyncChannel<number>(2, () => {
        overflowSeen = true
      })
      bounded.offer(10)
      bounded.offer(20)
      bounded.offer(30)
      expect(overflowSeen).toBe(true)
      const exit = yield* Effect.exit(Stream.runCollect(bounded.toStream()))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).toBeInstanceOf(DrainGuard.SyncChannelOverflowError)
      }
    }),
  )

  it.live("forkSupervised blocks work when revoked before start and always invokes onSettled and onRelease", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let workRan = false
      let settled = false
      let released = false
      const gate = yield* Deferred.make<void>()
      let revokeFn: ((opts?: DrainGuard.RevokeOptions) => void) | undefined

      const fiber = yield* DrainGuard.forkSupervised(
        scope,
        {},
        Effect.sync(() => {
          workRan = true
        }),
        {
          startGate: gate,
          onForked: (_f, revoke) => {
            revokeFn = revoke
          },
          onSettled: () =>
            Effect.sync(() => {
              settled = true
            }),
          onRelease: () => {
            released = true
          },
        },
      )

      revokeFn?.()
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.await(fiber)
      yield* Scope.close(scope, Exit.void)

      expect(workRan).toBe(false)
      expect(settled).toBe(true)
      expect(released).toBe(true)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("forkSupervised preserves nested acquireUseRelease finalizers on scope close", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const entered = yield* Deferred.make<void>()
      let resourceReleased = false
      let settledExtInt = false
      let released = false

      const fiber = yield* DrainGuard.forkSupervised(
        scope,
        {},
        Effect.acquireUseRelease(
          Deferred.succeed(entered, undefined),
          () => Effect.never,
          () =>
            Effect.sync(() => {
              resourceReleased = true
            }),
        ),
        {
          onSettled: (_exit, extInt) =>
            Effect.sync(() => {
              settledExtInt = extInt
            }),
          onRelease: () => {
            released = true
          },
        },
      )

      yield* Deferred.await(entered)
      yield* Scope.close(scope, Exit.void)
      yield* Fiber.await(fiber)

      expect(resourceReleased).toBe(true)
      expect(settledExtInt).toBe(true)
      expect(released).toBe(true)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("runDrain preserves caller interruptibility and cleans up waiting edges on interrupt", () =>
    Effect.gen(function* () {
      const waiter: DrainGuard.DrainOwner = {}
      const target: DrainGuard.DrainOwner = {}
      const entered = yield* Deferred.make<void>()

      const fiber = yield* DrainGuard.runDrain(target, {
        drain: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        onCycle: Effect.void,
      }).pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, waiter), Effect.forkChild)

      yield* Deferred.await(entered).pipe(Effect.timeout("1 second"))
      expect(DrainGuard.hasEdge(waiter, target)).toBe(true)

      yield* Fiber.interrupt(fiber).pipe(Effect.timeout("1 second"))
      expect(DrainGuard.hasEdge(waiter, target)).toBe(false)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("forkSupervised inside SynchronizedRef permit does not deadlock when parent scope closes concurrently", () =>
    Effect.gen(function* () {
      const parentScope = yield* Scope.make("parallel")
      const lock = yield* SynchronizedRef.make("idle")
      const settled = yield* Deferred.make<void>()
      const baseScheduler = yield* Scheduler.Scheduler
      let released = false
      let armYield = false
      let triggeredClose = false
      let closeFiber: Fiber.Fiber<void, never> | undefined

      const stepScheduler: Scheduler.Scheduler = {
        executionMode: baseScheduler.executionMode,
        shouldYield: (fiber) => {
          // parentScope starts Empty, becomes Open only after Scope.fork registers its child
          // scope (strictly after the early isScopeClosed(scope) check), and before Scope.addFinalizer.
          // Closing parentScope and yielding at that exact point forces Scope.addFinalizer to execute
          // its finalizer inline on callerFiber while holding lock's SynchronizedRef permit.
          if (armYield && !triggeredClose && parentScope.state._tag === "Open") {
            triggeredClose = true
            closeFiber = Effect.runFork(Scope.close(parentScope, Exit.void))
            return true
          }
          return baseScheduler.shouldYield(fiber)
        },
        makeDispatcher: () => baseScheduler.makeDispatcher(),
      }

      const runnerFiber = yield* SynchronizedRef.modifyEffect(
        lock,
        () =>
          Effect.gen(function* () {
            const w = yield* DrainGuard.forkSupervised(
              parentScope,
              {},
              Effect.never,
              {
                startImmediately: true,
                onForked: () => {
                  expect(parentScope.state._tag).toBe("Empty")
                  armYield = true
                },
                onSettled: () =>
                  SynchronizedRef.modify(lock, () => [undefined, "settled"] as const).pipe(
                    Effect.andThen(Deferred.succeed(settled, undefined)),
                    Effect.asVoid,
                  ),
                onRelease: () => {
                  released = true
                },
              },
            )
            armYield = false
            return [w, "started"] as const
          }),
      ).pipe(Effect.provideService(Scheduler.Scheduler, stepScheduler), Effect.forkChild)

      const worker = yield* Fiber.join(runnerFiber).pipe(Effect.timeout("2 seconds"))
      if (closeFiber !== undefined) {
        yield* Fiber.await(closeFiber).pipe(Effect.timeout("2 seconds"))
      }
      yield* Fiber.await(worker).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.await(settled).pipe(Effect.timeout("2 seconds"))

      expect(triggeredClose).toBe(true)
      expect(parentScope.state._tag).toBe("Closed")
      expect(yield* SynchronizedRef.get(lock)).toBe("settled")
      expect(released).toBe(true)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("registerCancelScan unregister clears stampedCancelOrigins on retained tokens without accumulating stale stamps", () =>
    Effect.gen(function* () {
      const retainedOwner: DrainGuard.DrainOwner = {}
      const scan1 = {}
      const scan2 = {}
      const unregister1 = DrainGuard.registerCancelScan(scan1)
      const unregister2 = DrainGuard.registerCancelScan(scan2)

      DrainGuard.stampCancelOrigin(retainedOwner, scan1)
      DrainGuard.stampCancelOrigin(retainedOwner, scan2)
      expect(DrainGuard.hasCancelOrigin(retainedOwner, undefined, scan1)).toBe(true)
      expect(DrainGuard.hasCancelOrigin(retainedOwner, undefined, scan2)).toBe(true)

      unregister1()
      expect(DrainGuard.hasCancelOrigin(retainedOwner, undefined, scan1)).toBe(false)
      expect(DrainGuard.hasCancelOrigin(retainedOwner, undefined, scan2)).toBe(true)
      expect(DrainGuard.inheritCancelOriginTokens(retainedOwner)).toEqual(new Set([scan2]))

      unregister2()
      expect(DrainGuard.hasCancelOrigin(retainedOwner, undefined, scan2)).toBe(false)
      expect(DrainGuard.inheritCancelOriginTokens(retainedOwner)).toBeUndefined()

      // Stamping after unregister is a no-op
      DrainGuard.stampCancelOrigin(retainedOwner, scan1)
      expect(DrainGuard.hasCancelOrigin(retainedOwner, undefined, scan1)).toBe(false)
    }),
  )

  it.live("interruptSafely schedules interruption asynchronously so synchronous Deferred waiters do not corrupt onInterrupt async continuations", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const ready = yield* Deferred.make<{ readonly tag: string }>()
      const observed = yield* Deferred.make<{ readonly wrapped: { readonly tag: string } }>()

      const worker = yield* Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            yield* Effect.forkDetach(
              Effect.sleep("10 millis").pipe(
                Effect.andThen(Deferred.succeed(ready, { tag: "ok" })),
                Effect.asVoid,
              ),
            )
            const mapped = yield* Deferred.await(ready).pipe(Effect.map((v) => ({ wrapped: v })))
            yield* Deferred.succeed(observed, mapped)
          }),
        ),
        Effect.forkChild,
      )

      yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"))
      yield* DrainGuard.interruptSafely(worker).pipe(Effect.timeout("2 seconds"))

      expect(yield* Deferred.await(observed).pipe(Effect.timeout("2 seconds"))).toEqual({
        wrapped: { tag: "ok" },
      })
    }),
  )
})
