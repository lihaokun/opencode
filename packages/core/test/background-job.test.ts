import { describe, expect } from "bun:test"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { it } from "./lib/effect"

const jobsLayer = LayerNode.compile(BackgroundJob.node)

describe("BackgroundJob", () => {
  it.live("tracks process-local work through explicit observation", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const latch = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        type: "test",
        metadata: { durable: false },
        run: Deferred.await(latch).pipe(Effect.as("done")),
      })

      expect(job).toMatchObject({ type: "test", status: "running", metadata: { durable: false } })
      expect(yield* jobs.wait({ id: job.id, timeout: 0 })).toMatchObject({
        timedOut: true,
        info: { status: "running" },
      })

      yield* Deferred.succeed(latch, undefined)
      expect(yield* jobs.wait({ id: job.id })).toMatchObject({
        timedOut: false,
        info: { status: "completed", output: "done" },
      })
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("publishes jobs before starting immediately settling work", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service

      yield* Effect.forEach(Array.from({ length: 100 }), (_, index) => {
        const id = `job_immediate_start_${index}`
        return Effect.gen(function* () {
          const job = yield* jobs.start({
            id,
            type: "test",
            run: jobs
              .get(id)
              .pipe(
                Effect.flatMap((info) =>
                  info?.status === "running"
                    ? Effect.succeed(`done-${index}`)
                    : Effect.fail("job started before publish"),
                ),
              ),
          })

          expect(yield* jobs.wait({ id: job.id })).toMatchObject({
            timedOut: false,
            info: { status: "completed", output: `done-${index}` },
          })
        })
      })
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("increments pending work before starting immediately settling extensions", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service

      yield* Effect.forEach(Array.from({ length: 100 }), (_, index) =>
        Effect.gen(function* () {
          const first = yield* Deferred.make<void>()
          const job = yield* jobs.start({
            type: "test",
            run: Deferred.await(first).pipe(Effect.as(`first-${index}`)),
          })

          expect(yield* jobs.extend({ id: job.id, run: Effect.succeed(`second-${index}`) })).toBe(true)
          expect((yield* jobs.get(job.id))?.status).toBe("running")

          yield* Deferred.succeed(first, undefined)
          expect(yield* jobs.wait({ id: job.id })).toMatchObject({
            timedOut: false,
            info: { status: "completed", output: `second-${index}` },
          })
        }),
      )
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("interrupts live work without promising settlement after the owning process-local scope closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const interrupted = yield* Deferred.make<void>()
      const jobs = yield* BackgroundJob.make.pipe(Scope.provide(scope))
      const job = yield* jobs.start({
        type: "test",
        run: Effect.never.pipe(Effect.ensuring(Deferred.succeed(interrupted, undefined))),
      })

      yield* Scope.close(scope, Exit.void)

      yield* Deferred.await(interrupted).pipe(Effect.timeout("1 second"))
      // The abandoned in-memory registry is not a durable observation channel.
      expect((yield* jobs.get(job.id))?.status).toBe("running")
    }),
  )

  it.live("cancel records a caller-provided output snapshot", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const latch = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        type: "shell",
        run: Deferred.await(latch).pipe(Effect.as("never recorded")),
      })

      const cancelled = yield* jobs.cancel(job.id, { output: "stopped\nbuffer-tail" })
      expect(cancelled?.status).toBe("cancelled")
      expect(cancelled?.output).toBe("stopped\nbuffer-tail")
      // The snapshot survives the interruption and is the single source a
      // post-cancel read (shell_output's settled branch) consults.
      expect((yield* jobs.get(job.id))).toMatchObject({
        status: "cancelled",
        output: "stopped\nbuffer-tail",
      })
      yield* Deferred.succeed(latch, undefined)
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("cancel without an output leaves output unset", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const latch = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        type: "test",
        run: Deferred.await(latch).pipe(Effect.as("late")),
      })

      const cancelled = yield* jobs.cancel(job.id)
      expect(cancelled?.status).toBe("cancelled")
      expect(cancelled?.output).toBeUndefined()
      yield* Deferred.succeed(latch, undefined)
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("cancel closes the job scope before wait and concurrent cancel resolve, even if caller is interrupted", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      let finalized = false
      const started = yield* Deferred.make<void>()
      const closing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        type: "test",
        run: Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(closing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(
                  Effect.sync(() => {
                    finalized = true
                  }),
                ),
              ),
            )
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          }),
        ),
      })
      yield* Deferred.await(started)

      // Waiter registered before cancel must observe finalized === true at the moment wait resolves.
      const beforeWait = yield* jobs
        .wait({ id: job.id })
        .pipe(Effect.map((result) => ({ ...result, finalized })), Effect.forkChild)

      // Start first cancel and wait until Scope.close has actually entered the finalizer.
      const firstCancel = yield* jobs.cancel(job.id).pipe(Effect.forkChild)
      yield* Deferred.await(closing)

      // Concurrent wait and second cancel entering DURING Scope.close must also wait until finalization finishes.
      const duringWait = yield* jobs
        .wait({ id: job.id })
        .pipe(Effect.map((result) => ({ ...result, finalized })), Effect.forkChild)
      const secondCancel = yield* jobs
        .cancel(job.id)
        .pipe(Effect.map((info) => ({ info, finalized })), Effect.forkChild)

      // Interrupt the first cancel caller while Scope.close is in flight: cancel must remain uninterruptible.
      const interruptFirst = yield* Fiber.interrupt(firstCancel).pipe(Effect.forkChild)
      yield* Effect.sleep("20 millis")
      expect(finalized).toBe(false)

      // Release the finalizer: every waiter and concurrent cancel must see finalized === true.
      yield* Deferred.succeed(release, undefined)
      const [w1, w2, c2] = yield* Effect.all([Fiber.join(beforeWait), Fiber.join(duringWait), Fiber.join(secondCancel)])
      yield* Fiber.await(interruptFirst)
      expect(w1.finalized).toBe(true)
      expect(w2.finalized).toBe(true)
      expect(c2.finalized).toBe(true)
      expect(w1.info?.status).toBe("cancelled")
      expect(w2.info?.status).toBe("cancelled")
      expect(c2.info?.status).toBe("cancelled")
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("makeWith releases lifecycle leases after physical work exits and fires onDisposed on scope shutdown", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const events: string[] = []
      const started = yield* Deferred.make<void>()

      const jobs = yield* BackgroundJob.makeWith({
        prepareLease: (info) =>
          Effect.succeed(() => {
            events.push(`acquire:${info.id}`)
            return {
              release: () => events.push(`release:${info.id}`),
              onDisposed: () => events.push(`disposed:${info.id}`),
              onCleanup: () => events.push(`cleanup:${info.id}`),
            }
          }),
      }).pipe(Scope.provide(scope))

      yield* jobs.start({
        id: "job_dispose_order",
        type: "shell",
        run: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      })
      yield* Deferred.await(started)

      yield* Scope.close(scope, Exit.void)
      expect(events).toEqual([
        "acquire:job_dispose_order",
        "disposed:job_dispose_order",
        "cleanup:job_dispose_order",
        "release:job_dispose_order",
      ])

      const afterClose = yield* Effect.exit(jobs.start({ id: "job_after_close", type: "shell", run: Effect.succeed("x") }))
      expect(Exit.isFailure(afterClose)).toBe(true)
      if (Exit.isFailure(afterClose)) {
        expect(Cause.squash(afterClose.cause)).toBeInstanceOf(BackgroundJob.BackgroundJobDisposedError)
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("cancelMatching cancels matching jobs, invokes onMarked, and returns cancelled snapshots", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const latch = yield* Deferred.make<void>()
      const j1 = yield* jobs.start({
        type: "shell",
        metadata: { sessionId: "ses_a" },
        run: Deferred.await(latch).pipe(Effect.as("a")),
      })
      const j2 = yield* jobs.start({
        type: "shell",
        metadata: { sessionId: "ses_b" },
        run: Deferred.await(latch).pipe(Effect.as("b")),
      })

      const markedIds: string[] = []
      const cancelled = yield* jobs.cancelMatching((info) => info.metadata?.sessionId === "ses_a", {
        output: () => "tail-a",
        onMarked: (items) => {
          for (const item of items) markedIds.push(item.id)
        },
      })

      expect(markedIds).toEqual([j1.id])
      expect(cancelled).toHaveLength(1)
      expect(cancelled[0]).toMatchObject({ id: j1.id, status: "cancelled", output: "tail-a" })
      expect((yield* jobs.get(j2.id))?.status).toBe("running")

      yield* Deferred.succeed(latch, undefined)
      expect((yield* jobs.wait({ id: j2.id })).info?.status).toBe("completed")
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("breaks self-cancel and self-wait deadlocks cleanly via DrainGuard", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const done = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        id: "job_self_cycle",
        type: "test",
        run: Effect.gen(function* () {
          const waited = yield* jobs.wait({ id: "job_self_cycle" })
          expect(waited.timedOut).toBe(true)
          yield* Effect.uninterruptible(
            jobs.cancel("job_self_cycle").pipe(Effect.andThen(Deferred.succeed(done, undefined))),
          )
          return "done"
        }),
      })
      yield* Deferred.await(done).pipe(Effect.timeout("2 seconds"))
      const result = yield* jobs.wait({ id: job.id }).pipe(Effect.timeout("2 seconds"))
      expect(result.info?.status).toBe("cancelled")
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("failed branch never adopts output from a later extension sequence", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const failGate = yield* Deferred.make<void>()

      const job = yield* jobs.start({
        id: "job_fail_no_later_output",
        type: "shell",
        run: Deferred.await(failGate).pipe(Effect.andThen(Effect.fail(new Error("branch-0-boom")))),
      })

      const extended = yield* jobs.extend({
        id: job.id,
        run: Effect.succeed("later-extension-output"),
      })
      expect(extended).toBe(true)

      yield* Deferred.succeed(failGate, undefined)
      const waited = yield* jobs.wait({ id: job.id, timeout: 2_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("error")
      expect(waited.info?.output).toBeUndefined()
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("wait returns a terminal cancelled snapshot when scope disposes a running job", () =>
    Effect.gen(function* () {
      const ownerScope = yield* Scope.make("parallel")
      const jobs = yield* BackgroundJob.makeWith().pipe(Scope.provide(ownerScope))
      const started = yield* Deferred.make<void>()

      const job = yield* jobs.start({
        id: "job_wait_dispose_terminal",
        type: "shell",
        run: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      })
      yield* Deferred.await(started).pipe(Effect.timeout("1 second"))

      const waitFiber = yield* jobs.wait({ id: job.id }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Scope.close(ownerScope, Exit.void)

      const waited = yield* Fiber.join(waitFiber).pipe(Effect.timeout("2 seconds"))
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
      expect(waited.info?.completed_at).toBeDefined()
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("reentrant scope disposal during commitLease unwinds acquired lease without leaking credit", () =>
    Effect.gen(function* () {
      const ownerScope = yield* Scope.make("parallel")
      const events: Array<string> = []
      let active = 0
      let cleanupInfo: BackgroundJob.Info | undefined
      const jobs = yield* BackgroundJob.makeWith({
        onCleanup: (info) => {
          cleanupInfo = info
        },
        prepareLease: (info) =>
          Effect.succeed(() => {
            active += 1
            events.push(`acquire:${info.id}`)
            // Synchronously dispose the owning scope during commitLease publication
            Effect.runSync(Scope.close(ownerScope, Exit.void))
            return {
              onDisposed: () => events.push(`disposed:${info.id}`),
              onCleanup: () => events.push(`cleanup:${info.id}`),
              release: () => {
                active -= 1
                events.push(`release:${info.id}`)
              },
            }
          }),
      }).pipe(Scope.provide(ownerScope))

      const exit = yield* jobs
        .start({
          id: "job_reentrant_dispose",
          type: "shell",
          run: Effect.succeed("should-not-run"),
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      expect(active).toBe(0)
      expect(cleanupInfo?.status).toBe("cancelled")
      expect(cleanupInfo?.completed_at).toBeDefined()
      expect(events).toEqual([
        "acquire:job_reentrant_dispose",
        "disposed:job_reentrant_dispose",
        "cleanup:job_reentrant_dispose",
        "release:job_reentrant_dispose",
      ])
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("JobLifecycle dynamically observes enclosingOwner cancellation across prepareLease and after commit", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const prepareEntered = yield* Deferred.make<void>()
      const releasePrepare = yield* Deferred.make<void>()
      const jobs = yield* BackgroundJob.makeWith({
        prepareLease: (info) =>
          Effect.gen(function* () {
            if (info.id === "job_dyn_prepare") {
              yield* Deferred.succeed(prepareEntered, undefined)
              yield* Deferred.await(releasePrepare)
            }
            return () => ({ release: () => {} })
          }),
      }).pipe(Scope.provide(scope))

      // Case 1: enclosingOwner flips cancelled WHILE start is paused in prepareLease
      let owner1Cancelled = false
      const owner1: DrainGuard.DrainOwner = {
        ownerSessionID: "ses_dyn_1",
        isExplicitlyCancelled: () => owner1Cancelled,
      }
      const start1 = yield* jobs
        .start({
          id: "job_dyn_prepare",
          type: "shell",
          metadata: { sessionId: "ses_dyn_1" },
          run: Effect.never,
        })
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, owner1), Effect.forkChild)
      yield* Deferred.await(prepareEntered).pipe(Effect.timeout("1 second"))
      owner1Cancelled = true
      yield* Deferred.succeed(releasePrepare, undefined)
      yield* Fiber.join(start1).pipe(Effect.timeout("2 seconds"))

      // Case 2: enclosingOwner flips cancelled AFTER job commits to state.jobs
      let owner2Cancelled = false
      const owner2: DrainGuard.DrainOwner = {
        ownerSessionID: "ses_dyn_2",
        isExplicitlyCancelled: () => owner2Cancelled,
      }
      const started2 = yield* Deferred.make<void>()
      yield* jobs
        .start({
          id: "job_dyn_postcommit",
          type: "shell",
          metadata: { sessionId: "ses_dyn_2" },
          run: Deferred.succeed(started2, undefined).pipe(Effect.andThen(Effect.never)),
        })
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, owner2))
      yield* Deferred.await(started2).pipe(Effect.timeout("1 second"))
      owner2Cancelled = true

      const cancelled = yield* jobs.cancelMatching((_job, meta) => meta?.derivedFromCancel === true)
      expect(cancelled.map((j) => j.id).sort()).toEqual(["job_dyn_postcommit", "job_dyn_prepare"])
      yield* Scope.close(scope, Exit.void)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("deferred cancel and cancelMatching do not resolve independent wait until physical cleanup completes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const jobs = yield* BackgroundJob.makeWith().pipe(Scope.provide(scope))

      // Case 1: cancel inside InRunnerHook defers closeLifecycle -> independent wait must stay pending until cleanup completes
      const started1 = yield* Deferred.make<void>()
      const cleanupEntered1 = yield* Deferred.make<void>()
      const releaseCleanup1 = yield* Deferred.make<void>()
      let cleanupFinished1 = false

      yield* jobs.start({
        id: "job_deferred_wait_hook",
        type: "shell",
        run: Effect.acquireUseRelease(
          Deferred.succeed(started1, undefined),
          () => Effect.never,
          () =>
            Deferred.succeed(cleanupEntered1, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCleanup1)),
              Effect.andThen(
                Effect.sync(() => {
                  cleanupFinished1 = true
                }),
              ),
            ),
        ).pipe(Effect.as("never")),
      })
      yield* Deferred.await(started1).pipe(Effect.timeout("1 second"))

      let wait1Resolved = false
      const wait1Fiber = yield* jobs
        .wait({ id: "job_deferred_wait_hook" })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              wait1Resolved = true
            }),
          ),
          Effect.forkChild,
        )
      yield* Effect.yieldNow

      yield* DrainGuard.withRunnerHook(jobs.cancel("job_deferred_wait_hook"))
      yield* Deferred.await(cleanupEntered1).pipe(Effect.timeout("1 second"))
      yield* Effect.sleep("25 millis")
      expect(cleanupFinished1).toBe(false)
      expect(wait1Resolved).toBe(false)

      yield* Deferred.succeed(releaseCleanup1, undefined)
      const wait1Res = yield* Fiber.join(wait1Fiber).pipe(Effect.timeout("2 seconds"))
      expect(cleanupFinished1).toBe(true)
      expect(wait1Res.timedOut).toBe(false)
      expect(wait1Res.info?.status).toBe("cancelled")

      // Case 2: self-enclosing cancelMatching with onDeferredSelfClose -> independent wait stays pending until deferred close finishes
      const started2 = yield* Deferred.make<void>()
      const selfCancelReturned = yield* Deferred.make<void>()
      const cleanupEntered2 = yield* Deferred.make<void>()
      const releaseCleanup2 = yield* Deferred.make<void>()
      let cleanupFinished2 = false
      const deferredCloses: Array<() => Effect.Effect<void>> = []

      yield* jobs.start({
        id: "job_deferred_wait_self",
        type: "shell",
        run: Effect.acquireUseRelease(
          Deferred.succeed(started2, undefined),
          () =>
            jobs
              .cancelMatching((job) => job.id === "job_deferred_wait_self", {
                onDeferredSelfClose: (close) => {
                  deferredCloses.push(close)
                },
              })
              .pipe(
                Effect.andThen(Deferred.succeed(selfCancelReturned, undefined)),
                Effect.andThen(Effect.never),
              ),
          () =>
            Deferred.succeed(cleanupEntered2, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCleanup2)),
              Effect.andThen(
                Effect.sync(() => {
                  cleanupFinished2 = true
                }),
              ),
            ),
        ).pipe(Effect.as("never")),
      })
      yield* Deferred.await(started2).pipe(Effect.timeout("1 second"))
      yield* Deferred.await(selfCancelReturned).pipe(Effect.timeout("1 second"))
      expect(deferredCloses.length).toBe(1)

      let wait2Resolved = false
      const wait2Fiber = yield* jobs
        .wait({ id: "job_deferred_wait_self" })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              wait2Resolved = true
            }),
          ),
          Effect.forkChild,
        )
      yield* Effect.sleep("25 millis")
      expect(wait2Resolved).toBe(false)

      const closeFiber = yield* deferredCloses[0]!().pipe(Effect.forkChild)
      yield* Deferred.await(cleanupEntered2).pipe(Effect.timeout("1 second"))
      yield* Effect.sleep("25 millis")
      expect(cleanupFinished2).toBe(false)
      expect(wait2Resolved).toBe(false)

      yield* Deferred.succeed(releaseCleanup2, undefined)
      yield* Fiber.join(closeFiber).pipe(Effect.timeout("2 seconds"))
      const wait2Res = yield* Fiber.join(wait2Fiber).pipe(Effect.timeout("2 seconds"))
      expect(cleanupFinished2).toBe(true)
      expect(wait2Res.timedOut).toBe(false)
      expect(wait2Res.info?.status).toBe("cancelled")

      yield* Scope.close(scope, Exit.void)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("worker-initiated Effect.interrupt defers wait resolution until workScope cleanup and lease release complete", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let leaseReleased = false
      let cleanupFinished = false
      const cleanupEntered = yield* Deferred.make<void>()
      const releaseCleanup = yield* Deferred.make<void>()
      const jobs = yield* BackgroundJob.makeWith({
        prepareLease: () =>
          Effect.succeed(() => ({
            release: () => {
              leaseReleased = true
            },
          })),
      }).pipe(Scope.provide(scope))

      const branch0Gate = yield* Deferred.make<void>()

      yield* jobs.start({
        id: "job_self_interrupt_wait_order",
        type: "shell",
        run: Deferred.await(branch0Gate).pipe(Effect.andThen(Effect.interrupt), Effect.as("never")),
      })
      yield* jobs.extend({
        id: "job_self_interrupt_wait_order",
        run: Effect.never.pipe(
          Effect.ensuring(
            Deferred.succeed(cleanupEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCleanup)),
              Effect.andThen(
                Effect.sync(() => {
                  cleanupFinished = true
                }),
              ),
            ),
          ),
          Effect.as("extended"),
        ),
      })

      let waitResolved = false
      const waitFiber = yield* jobs
        .wait({ id: "job_self_interrupt_wait_order" })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              waitResolved = true
            }),
          ),
          Effect.forkChild,
        )
      yield* Effect.yieldNow

      // Trigger worker-initiated self-interruption on branch 0 while extended branch 1 cleanup
      // remains blocked in workScope on releaseCleanup (isolating deferred lc.done settlement).
      yield* Deferred.succeed(branch0Gate, undefined)
      yield* Deferred.await(cleanupEntered).pipe(Effect.timeout("1 second"))
      yield* Effect.sleep("25 millis")
      expect((yield* jobs.get("job_self_interrupt_wait_order"))?.status).toBe("cancelled")
      expect(cleanupFinished).toBe(false)
      expect(leaseReleased).toBe(false)
      expect(waitResolved).toBe(false)

      yield* Deferred.succeed(releaseCleanup, undefined)
      const waited = yield* Fiber.join(waitFiber).pipe(Effect.timeout("2 seconds"))
      expect(cleanupFinished).toBe(true)
      expect(leaseReleased).toBe(true)
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")

      yield* Scope.close(scope, Exit.void)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("active cancel scans are isolated per database domain so wait in domain B is unaffected by cancel in domain A", () =>
    Effect.gen(function* () {
      const domainA = Symbol("domainA")
      const domainB = Symbol("domainB")
      const scopeB = yield* Scope.make()
      const jobsB = yield* BackgroundJob.makeWith({ domainToken: domainB }).pipe(Scope.provide(scopeB))
      const releaseJobB = yield* Deferred.make<void>()
      const jobBStarted = yield* Deferred.make<void>()

      const sharedParent = "ses_shared_parent"
      const sharedChild = "ses_shared_child"

      // Register active cancel scan in domain A targeting both sharedParent and sharedChild
      const scanA = {}
      const unregisterA = DrainGuard.registerCancelScan(scanA, domainA)
      DrainGuard.addCancelScanTarget(scanA, sharedParent)
      DrainGuard.addCancelScanTarget(scanA, sharedChild)

      try {
        // Start a job in domain B whose creator/target IDs collide with domain A's cancelling sessions
        const ownerB: DrainGuard.DrainOwner = { kind: "runner", ownerSessionID: sharedChild, creatorSessionID: sharedChild }
        const started = yield* jobsB
          .start({
            id: "job_domain_b",
            type: "shell",
            metadata: { sessionId: sharedParent, parentSessionId: sharedParent },
            run: Deferred.succeed(jobBStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseJobB)),
              Effect.as("domain-b-ok"),
            ),
          })
          .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, ownerB))
        yield* Deferred.await(jobBStarted).pipe(Effect.timeout("1 second"))

        // Waiting in domain B with short timeout must NOT cancel domain B's job because scanA belongs to domain A
        const timedOut = yield* jobsB.wait({ id: started.id, timeout: 30 })
        expect(timedOut.timedOut).toBe(true)
        expect((yield* jobsB.get(started.id))?.status).toBe("running")

        yield* Deferred.succeed(releaseJobB, undefined)
        const completed = yield* jobsB.wait({ id: started.id }).pipe(Effect.timeout("1 second"))
        expect(completed.timedOut).toBe(false)
        expect(completed.info?.status).toBe("completed")
        expect(completed.info?.output).toBe("domain-b-ok")
      } finally {
        unregisterA()
        yield* Scope.close(scopeB, Exit.void)
      }
    }),
  )

  it.live("wait on a superseded cancel-derived job whose ID was reused does not cancel the independent replacement", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const domainToken = Symbol("bg-wait-reuse-domain")
      const targetSession = "ses_wait_reuse"
      const sharedId = "job_reused_during_wait"

      const jobs = yield* BackgroundJob.makeWith({ domainToken }).pipe(Scope.provide(scope))
      const scan = {}
      const unregisterScan = DrainGuard.registerCancelScan(scan, domainToken)
      DrainGuard.addCancelScanTarget(scan, targetSession)

      const job1Started = yield* Deferred.make<void>()
      const releaseJob1 = yield* Deferred.make<void>()
      const job2Started = yield* Deferred.make<void>()
      const releaseJob2 = yield* Deferred.make<void>()
      const cancelGateEntered = yield* Deferred.make<void>()
      const resumeCancelGate = yield* Deferred.make<void>()

      try {
        let cancelDerivedNow = false
        const job1Owner: DrainGuard.DrainOwner = {
          kind: "runner",
          ownerSessionID: targetSession,
          creatorSessionID: targetSession,
          isDerivedFromCancel: () => cancelDerivedNow,
        }

        // Start job1 with cancelDerivedNow === false so BackgroundJob.start does NOT cache derivedSnapshot = true.
        yield* jobs
          .start({
            id: sharedId,
            type: "shell",
            metadata: { sessionId: targetSession },
            run: Deferred.succeed(job1Started, undefined).pipe(
              Effect.andThen(Deferred.await(releaseJob1)),
              Effect.as("job1-done"),
            ),
          })
          .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, job1Owner))
        yield* Deferred.await(job1Started).pipe(Effect.timeout("1 second"))

        // Flip owner to cancel-derived and freeze wait() right inside cancelById before SynchronizedRef.modify(state.jobs).
        cancelDerivedNow = true
        const baseClock = yield* Clock.Clock
        const gatedClock: Clock.Clock = Object.assign(
          Object.create(Object.getPrototypeOf(baseClock)),
          baseClock,
          {
            currentTimeMillis: Deferred.succeed(cancelGateEntered, undefined).pipe(
              Effect.andThen(Deferred.await(resumeCancelGate)),
              Effect.andThen(baseClock.currentTimeMillis),
            ),
          },
        )

        const waitFiber = yield* jobs
          .wait({ id: sharedId })
          .pipe(Effect.provideService(Clock.Clock, gatedClock), Effect.forkChild)
        yield* Deferred.await(cancelGateEntered).pipe(Effect.timeout("1 second"))

        // Complete original job1 and start an independent replacement job2 reusing the EXACT same ID.
        yield* Deferred.succeed(releaseJob1, undefined)
        while ((yield* jobs.get(sharedId))?.status === "running") {
          yield* Effect.yieldNow
        }
        expect((yield* jobs.get(sharedId))?.status).toBe("completed")

        yield* jobs.start({
          id: sharedId,
          type: "shell",
          metadata: { sessionId: targetSession },
          run: Deferred.succeed(job2Started, undefined).pipe(
            Effect.andThen(Deferred.await(releaseJob2)),
            Effect.as("job2-replacement-ok"),
          ),
        })
        yield* Deferred.await(job2Started).pipe(Effect.timeout("1 second"))
        expect((yield* jobs.get(sharedId))?.status).toBe("running")

        // Resume waitFiber's cancelById(sharedId, undefined, job1.token): token mismatch must NOT cancel job2!
        yield* Deferred.succeed(resumeCancelGate, undefined)
        const waitRes = yield* Fiber.join(waitFiber).pipe(Effect.timeout("1 second"))
        expect(waitRes.timedOut).toBe(false)
        expect(waitRes.info?.status).toBe("completed")
        expect(waitRes.info?.output).toBe("job1-done")

        // Independent replacement job2 must still be running and finish cleanly unaffected!
        expect((yield* jobs.get(sharedId))?.status).toBe("running")
        yield* Deferred.succeed(releaseJob2, undefined)
        const job2Res = yield* jobs.wait({ id: sharedId }).pipe(Effect.timeout("1 second"))
        expect(job2Res.timedOut).toBe(false)
        expect(job2Res.info?.status).toBe("completed")
        expect(job2Res.info?.output).toBe("job2-replacement-ok")
      } finally {
        unregisterScan()
        yield* Deferred.succeed(resumeCancelGate, undefined).pipe(Effect.ignore)
        yield* Deferred.succeed(releaseJob1, undefined).pipe(Effect.ignore)
        yield* Deferred.succeed(releaseJob2, undefined).pipe(Effect.ignore)
        yield* Scope.close(scope, Exit.void)
      }
    }),
  )

  it.live("scan-triggered wait honors zero-timeout polls and runner-hook cycles without returning timedOut: false before physical cleanup", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const domainToken = Symbol("bg-wait-timeout-cycle-domain")
      const targetSession = "ses_wait_timeout_cycle"
      const jobs = yield* BackgroundJob.makeWith({ domainToken }).pipe(Scope.provide(scope))
      const scan = {}
      const unregisterScan = DrainGuard.registerCancelScan(scan, domainToken)
      DrainGuard.addCancelScanTarget(scan, targetSession)

      const releaseFinA = yield* Deferred.make<void>()
      const releaseFinB = yield* Deferred.make<void>()
      try {
        // Case A: zero-timeout poll must NOT block on a finalizer awaiting a signal from the caller
        const startedA = yield* Deferred.make<void>()
        const finAEntered = yield* Deferred.make<void>()
        let finADone = false
        const ownerA: DrainGuard.DrainOwner = {
          kind: "runner",
          ownerSessionID: targetSession,
          creatorSessionID: targetSession,
          isDerivedFromCancel: () => true,
        }
        yield* jobs
          .start({
            id: "job_zero_timeout_poll",
            type: "shell",
            metadata: { sessionId: targetSession },
            run: Deferred.succeed(startedA, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(finAEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFinA)),
                  Effect.andThen(
                    Effect.sync(() => {
                      finADone = true
                    }),
                  ),
                ),
              ),
              Effect.as("never"),
            ),
          })
          .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, ownerA))
        yield* Deferred.await(startedA).pipe(Effect.timeout("1 second"))

        const pollRes = yield* jobs.wait({ id: "job_zero_timeout_poll", timeout: 0 }).pipe(Effect.timeout("1 second"))
        expect(pollRes.timedOut).toBe(true)
        expect(finADone).toBe(false)

        // Finalizer runs asynchronously and completes once caller releases signal
        yield* Deferred.await(finAEntered).pipe(Effect.timeout("1 second"))
        yield* Deferred.succeed(releaseFinA, undefined)
        const settledA = yield* jobs.wait({ id: "job_zero_timeout_poll" }).pipe(Effect.timeout("1 second"))
        expect(settledA.timedOut).toBe(false)
        expect(settledA.info?.status).toBe("cancelled")
        expect(finADone).toBe(true)

        // Case B: calling wait() inside InRunnerHook must return timedOut: true (never timedOut: false before cleanup)
        const startedB = yield* Deferred.make<void>()
        const finBEntered = yield* Deferred.make<void>()
        let finBDone = false
        yield* jobs
          .start({
            id: "job_hook_wait_cycle",
            type: "shell",
            metadata: { sessionId: targetSession },
            run: Deferred.succeed(startedB, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(finBEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFinB)),
                  Effect.andThen(
                    Effect.sync(() => {
                      finBDone = true
                    }),
                  ),
                ),
              ),
              Effect.as("never"),
            ),
          })
          .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, ownerA))
        yield* Deferred.await(startedB).pipe(Effect.timeout("1 second"))

        const hookRes = yield* DrainGuard.withRunnerHook(jobs.wait({ id: "job_hook_wait_cycle" })).pipe(
          Effect.timeout("1 second"),
        )
        expect(hookRes.timedOut).toBe(true)
        expect(finBDone).toBe(false)

        yield* Deferred.await(finBEntered).pipe(Effect.timeout("1 second"))
        yield* Deferred.succeed(releaseFinB, undefined)
        const settledB = yield* jobs.wait({ id: "job_hook_wait_cycle" }).pipe(Effect.timeout("1 second"))
        expect(settledB.timedOut).toBe(false)
        expect(settledB.info?.status).toBe("cancelled")
        expect(finBDone).toBe(true)
      } finally {
        unregisterScan()
        yield* Deferred.succeed(releaseFinA, undefined).pipe(Effect.ignore)
        yield* Deferred.succeed(releaseFinB, undefined).pipe(Effect.ignore)
        yield* Scope.close(scope, Exit.void)
      }
    }),
  )

  it.live("scan-triggered wait cancellation preserves adapter-owned cancelOutput snapshot before cleanup runs", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const domainToken = Symbol("cancel-output-domain")
      const scanToken = {}
      const targetSession = "ses_scan_cancel_output"
      const unregisterScan = DrainGuard.registerCancelScan(scanToken, domainToken)
      DrainGuard.addCancelScanTarget(scanToken, targetSession)
      const buffers = new Map<string, string>([["job_scan_out", "partial shell stdout"]])
      let cleanupObservedOutput: string | undefined

      try {
        const jobs = yield* BackgroundJob.makeWith({
          domainToken,
          cancelOutput: (info) => {
            const buf = buffers.get(info.id)
            return buf !== undefined ? `stopped\n${buf}` : undefined
          },
          onCleanup: (info) => {
            cleanupObservedOutput = info.output
            buffers.delete(info.id)
          },
        }).pipe(Scope.provide(scope))

        const owner: DrainGuard.DrainOwner = { ownerSessionID: targetSession }
        DrainGuard.stampCancelOrigin(owner, scanToken)

        const started = yield* Deferred.make<void>()
        yield* jobs
          .start({
            id: "job_scan_out",
            type: "shell",
            metadata: { sessionId: targetSession },
            run: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.as("never")),
          })
          .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, owner))
        yield* Deferred.await(started).pipe(Effect.timeout("1 second"))

        const res = yield* jobs.wait({ id: "job_scan_out" }).pipe(Effect.timeout("1 second"))
        expect(res.timedOut).toBe(false)
        expect(res.info?.status).toBe("cancelled")
        expect(res.info?.output).toBe("stopped\npartial shell stdout")
        expect(cleanupObservedOutput).toBe("stopped\npartial shell stdout")
      } finally {
        unregisterScan()
        yield* Scope.close(scope, Exit.void)
      }
    }),
  )

  it.live("reentrant disposal during commitLease retains provisional token and invokes onSettledEmpty once strictly after cleanup and lease release", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const events: Array<string> = []
      let settledCount = 0
      let disposeFiber: Fiber.Fiber<void, never> | undefined

      const jobs = yield* BackgroundJob.makeWith({
        prepareLease: () =>
          Effect.succeed(() => {
            events.push("commit-entered")
            // Synchronously initiate scope disposal while provisionalToken is active
            disposeFiber = Effect.runFork(Scope.close(scope, Exit.void))
            return {
              onDisposed: () => {
                events.push("lease-onDisposed")
              },
              onCleanup: () => {
                events.push("lease-onCleanup")
              },
              release: () => {
                events.push("lease-release")
              },
            }
          }),
        onDisposed: () => {
          events.push("opt-onDisposed")
        },
        onCleanup: () => {
          events.push("opt-onCleanup")
        },
        onSettledEmpty: () => {
          settledCount += 1
          events.push("settled-empty")
        },
      }).pipe(Scope.provide(scope))

      const startExit = yield* jobs
        .start({
          id: "job_reentrant_commit_dispose",
          type: "shell",
          run: Effect.succeed("never"),
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(startExit)).toBe(true)
      if (disposeFiber !== undefined) yield* Fiber.await(disposeFiber).pipe(Effect.timeout("1 second"))
      yield* Scope.close(scope, Exit.void)

      expect(settledCount).toBe(1)
      expect(events).toEqual([
        "commit-entered",
        "lease-onDisposed",
        "opt-onDisposed",
        "lease-onCleanup",
        "opt-onCleanup",
        "lease-release",
        "settled-empty",
      ])
    }),
  )

  it.live("tryFinalize retains finalizing guard through onCleanup and lease.release before invoking onSettledEmpty on reentrant disposal", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const events: Array<string> = []
      let settledCount = 0
      let disposeFiber: Fiber.Fiber<void, never> | undefined
      const finalizedDone = yield* Deferred.make<void>()

      const jobs = yield* BackgroundJob.makeWith({
        prepareLease: () =>
          Effect.succeed(() => ({
            release: () => {
              events.push("lease-release")
            },
          })),
        onCleanup: () => {
          events.push("opt-onCleanup")
          // Synchronously initiate scope disposal during tryFinalize AFTER liveLifecycles.delete(lc)
          disposeFiber = Effect.runFork(Scope.close(scope, Exit.void))
        },
        onSettledEmpty: () => {
          settledCount += 1
          events.push("settled-empty")
          Deferred.doneUnsafe(finalizedDone, Exit.void)
        },
      }).pipe(Scope.provide(scope))

      yield* jobs.start({
        id: "job_tryfinalize_reentrant_dispose",
        type: "shell",
        run: Effect.succeed("ok"),
      })
      yield* jobs.wait({ id: "job_tryfinalize_reentrant_dispose" }).pipe(Effect.timeout("1 second"))
      yield* Deferred.await(finalizedDone).pipe(Effect.timeout("1 second"))
      if (disposeFiber !== undefined) yield* Fiber.await(disposeFiber).pipe(Effect.timeout("1 second"))
      yield* Scope.close(scope, Exit.void)

      expect(settledCount).toBe(1)
      expect(events).toEqual(["opt-onCleanup", "lease-release", "settled-empty"])
    }),
  )

  it.live("scope disposal awaits provisional acquisition completion and forwards reentrant/cyclic provisional drains via onPendingDrain", () =>
    Effect.gen(function* () {
      // 1) Synchronous reentrant disposal during commitLease (prov.committing === true) forwards prov.done
      // via onPendingDrain without blocking commitLease, and resolves/untracks strictly after lease.release().
      const scopeA = yield* Scope.make("parallel")
      const pendingDonesA: Array<Deferred.Deferred<void>> = []
      let untrackedA = 0
      let leaseReleasedA = false
      let doneWasSettledBeforeRelease = false
      const jobsA = yield* BackgroundJob.makeWith({
        prepareLease: () =>
          Effect.succeed(() => {
            Effect.runSync(Scope.close(scopeA, Exit.void))
            return {
              release: () => {
                if (pendingDonesA.some((d) => Deferred.isDoneUnsafe(d))) doneWasSettledBeforeRelease = true
                leaseReleasedA = true
              },
            }
          }),
        onPendingDrain: (_owner, done) => {
          pendingDonesA.push(done)
          return () => {
            untrackedA += 1
          }
        },
      }).pipe(Scope.provide(scopeA))

      const startExitA = yield* jobsA
        .start({ id: "job_prov_drain_reentrant", type: "shell", run: Effect.succeed("never") })
        .pipe(Effect.exit)
      expect(Exit.isFailure(startExitA)).toBe(true)
      expect(leaseReleasedA).toBe(true)
      expect(doneWasSettledBeforeRelease).toBe(false)
      expect(pendingDonesA.length).toBeGreaterThanOrEqual(1)
      for (const d of pendingDonesA) expect(Deferred.isDoneUnsafe(d)).toBe(true)
      expect(untrackedA).toBe(pendingDonesA.length)

      // 2) Non-cyclic async disposal arriving while prov.committing === false (during rejected-acquisition
      // Disposed cleanup) genuinely suspends on Deferred.await(prov.done) until releaseProvisional() runs.
      const scopeB = yield* Scope.make("parallel")
      const pendingDonesB: Array<Deferred.Deferred<void>> = []
      let cleanupDoneB = false
      let disposeFinishedB = false
      let disposedAfterCleanupB = false
      let disposeSuspendedDuringCleanupB = false
      let disposeFiberB: Fiber.Fiber<void, never> | undefined
      const jobsB = yield* BackgroundJob.makeWith({
        prepareLease: () => Effect.succeed(() => undefined),
        onPendingDrain: (_owner, done) => {
          pendingDonesB.push(done)
          return () => {}
        },
        onCleanup: () => {
          disposeFiberB = Effect.runFork(
            Scope.close(scopeB, Exit.void).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  disposedAfterCleanupB = cleanupDoneB
                  disposeFinishedB = true
                }),
              ),
            ),
          )
          disposeSuspendedDuringCleanupB = !disposeFinishedB && disposeFiberB.pollUnsafe() === undefined
          cleanupDoneB = true
        },
      }).pipe(Scope.provide(scopeB))

      const startExitB = yield* jobsB
        .start({ id: "job_prov_drain_async", type: "shell", run: Effect.succeed("never") })
        .pipe(Effect.exit)
      if (disposeFiberB !== undefined) yield* Fiber.await(disposeFiberB).pipe(Effect.timeout("1 second"))
      expect(Exit.isFailure(startExitB)).toBe(true)
      expect(cleanupDoneB).toBe(true)
      expect(disposeSuspendedDuringCleanupB).toBe(true)
      expect(disposeFinishedB).toBe(true)
      expect(disposedAfterCleanupB).toBe(true)
      expect(pendingDonesB.length).toBe(0)

      // 3) Cyclic/runner-hook disposal arriving while prov.committing === false hits DrainGuard.runDrain's
      // onCycle branch and forwards prov.done via onPendingDrain, resolving and untracking after cleanup.
      const scopeC = yield* Scope.make("parallel")
      const pendingDonesC: Array<Deferred.Deferred<void>> = []
      let untrackedC = 0
      let observedPendingDuringCleanupC = 0
      let doneSettledDuringCleanupC = false
      let untrackedDuringCleanupC = 0
      let disposeFiberC: Fiber.Fiber<void, never> | undefined
      const jobsC = yield* BackgroundJob.makeWith({
        prepareLease: () => Effect.succeed(() => undefined),
        onPendingDrain: (_owner, done) => {
          pendingDonesC.push(done)
          return () => {
            untrackedC += 1
          }
        },
        onCleanup: () => {
          disposeFiberC = Effect.runFork(DrainGuard.withRunnerHook(Scope.close(scopeC, Exit.void)))
          observedPendingDuringCleanupC = pendingDonesC.length
          doneSettledDuringCleanupC = pendingDonesC.some((d) => Deferred.isDoneUnsafe(d))
          untrackedDuringCleanupC = untrackedC
        },
      }).pipe(Scope.provide(scopeC))

      const startExitC = yield* jobsC
        .start({ id: "job_prov_drain_cyclic", type: "shell", run: Effect.succeed("never") })
        .pipe(Effect.exit)
      if (disposeFiberC !== undefined) yield* Fiber.await(disposeFiberC).pipe(Effect.timeout("1 second"))
      expect(Exit.isFailure(startExitC)).toBe(true)
      expect(observedPendingDuringCleanupC).toBe(1)
      expect(doneSettledDuringCleanupC).toBe(false)
      expect(untrackedDuringCleanupC).toBe(0)
      expect(pendingDonesC.length).toBe(1)
      expect(Deferred.isDoneUnsafe(pendingDonesC[0]!)).toBe(true)
      expect(untrackedC).toBe(1)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )
})
