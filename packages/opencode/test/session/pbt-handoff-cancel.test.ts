import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { SessionTreeActivityEvent } from "@opencode-ai/schema/session-tree-activity-event"
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  ManagedRuntime,
  Option,
  Scheduler,
  Schema,
  Scope,
} from "effect"
import FastCheck from "fast-check"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { BackgroundJob } from "@/background/job"
import { InstanceRef, provideWorkspace } from "@/effect/instance-ref"
import { InstanceRegistry } from "@/effect/instance-registry"
import { Runner } from "@/effect/runner"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Permission } from "@/permission"
import { Question } from "@/question"
import { Session } from "@/session/session"
import { SessionRunState } from "@/session/run-state"
import { MessageID, SessionID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { SessionTreeActivity } from "@/session/tree-activity"
import { testEffect } from "../lib/effect"

const TestDurablePersistEvent = EventV2.define({
  type: "test.handoff.persist",
  durable: {
    version: 1,
    aggregate: "id",
  },
  schema: {
    id: Schema.String,
    value: Schema.String,
  },
})

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      SessionTreeActivity.node,
      SessionStatus.node,
      BackgroundJob.node,
      SessionRunState.node,
      Session.node,
      SessionProjector.node,
      Permission.node,
      Question.node,
      EventV2Bridge.node,
      Database.node,
      // drainBarrierNode last so LIFO teardown finalizes it first
      SessionTreeActivity.drainBarrierNode,
    ]),
  ),
)

const fallbackResult = {} as SessionV1.WithParts

function collectTreeEvents(events: EventV2.Interface, rootID: SessionID) {
  const timeline: Array<
    | { readonly kind: "activity"; readonly sessionID: string; readonly active: number; readonly messageID?: string }
    | { readonly kind: "status"; readonly sessionID: string; readonly status: string }
  > = []
  const off = events.onPublishedSync((ev) => {
    if (ev.type === SessionTreeActivityEvent.Activity.type) {
      const data = ev.data as {
        readonly rootID: string
        readonly sessionID: string
        readonly active: number
        readonly messageID?: string
      }
      if (data.rootID === rootID) {
        timeline.push({
          kind: "activity",
          sessionID: data.sessionID,
          active: data.active,
          ...(data.messageID !== undefined ? { messageID: data.messageID } : {}),
        })
      }
      return
    }
    if (ev.type === SessionStatus.Event.Status.type) {
      const data = ev.data as { readonly sessionID: string; readonly status: { readonly type: string } }
      timeline.push({ kind: "status", sessionID: data.sessionID, status: data.status.type })
    }
  })
  return { timeline, off }
}

describe("PBT-2 & Handoff/Cancel Contracts", () => {
  it.instance(
    "PBT-2: interleaved S1a admission, S1b run/shell, S2 background jobs, S3 deliveries, and cancel preserve valid exits, leases, and zero leaks (seed 128129, 30 runs)",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const runState = yield* SessionRunState.Service
        const jobs = yield* BackgroundJob.Service
        const activity = yield* SessionTreeActivity.Service
        const events = yield* EventV2Bridge.Service
        const services = yield* Effect.context<never>()

        type Action = "admit_run" | "shell_then_run" | "bg_job" | "delivery" | "cancel_root"
        const seqArb = FastCheck.array(
          FastCheck.constantFrom<Action>("admit_run", "shell_then_run", "bg_job", "delivery", "cancel_root"),
          { minLength: 2, maxLength: 6 },
        )

        let runIdx = 0
        yield* Effect.promise(() =>
          FastCheck.assert(
            FastCheck.asyncProperty(seqArb, async (actions) => {
              const idx = ++runIdx
              await Effect.runPromise(
                Effect.gen(function* () {
                  const root = yield* sessions.create({ title: `pbt2-root-${idx}` })
                  const child = yield* sessions.create({ parentID: root.id, title: `pbt2-child-${idx}` })
                  const { timeline, off } = collectTreeEvents(events, root.id)
                  const infraErrors: string[] = []
                  const offErr = events.onPublishedSync((ev) => {
                    if (ev.type !== SessionV1.Event.Error.type) return
                    const d = ev.data as { readonly sessionID?: string; readonly error?: { readonly data?: { readonly ref?: string } } }
                    const ref = d.error?.data?.ref
                    if (
                      (d.sessionID === root.id || d.sessionID === child.id) &&
                      ref === Runner.RUNNER_INFRASTRUCTURE_ERROR_REF
                    ) {
                      infraErrors.push(ref)
                    }
                  })
                  const fibers: Array<Fiber.Fiber<Exit.Exit<unknown, unknown>, never>> = []
                  const gates: Array<Deferred.Deferred<void>> = []
                  const jobIds: string[] = []

                  try {
                    for (let step = 0; step < actions.length; step++) {
                      const action = actions[step]!
                      if (action === "admit_run") {
                        const gate = yield* Deferred.make<void>()
                        gates.push(gate)
                        const msgID = MessageID.make(`msg_pbt2_${idx}_${step}`)
                        const f = yield* runState
                          .withPromptAdmission(
                            root.id,
                            msgID,
                            runState.ensureRunning(
                              root.id,
                              Effect.succeed(fallbackResult),
                              Deferred.await(gate).pipe(Effect.as(fallbackResult)),
                            ),
                          )
                          .pipe(Effect.exit, Effect.forkChild)
                        fibers.push(f)
                        yield* Effect.yieldNow
                        continue
                      }

                      if (action === "shell_then_run") {
                        const shellGate = yield* Deferred.make<void>()
                        const runGate = yield* Deferred.make<void>()
                        gates.push(shellGate, runGate)
                        const sh = yield* runState
                          .startShell(
                            child.id,
                            Effect.succeed(fallbackResult),
                            Deferred.await(shellGate).pipe(Effect.as(fallbackResult)),
                          )
                          .pipe(Effect.exit, Effect.forkChild)
                        yield* Effect.yieldNow
                        const queued = yield* runState
                          .ensureRunning(
                            child.id,
                            Effect.succeed(fallbackResult),
                            Deferred.await(runGate).pipe(Effect.as(fallbackResult)),
                          )
                          .pipe(Effect.exit, Effect.forkChild)
                        fibers.push(sh, queued)
                        yield* Effect.yieldNow
                        continue
                      }

                      if (action === "bg_job") {
                        const gate = yield* Deferred.make<void>()
                        gates.push(gate)
                        const jobId = `job_pbt2_${idx}_${step}`
                        jobIds.push(jobId)
                        yield* jobs.start({
                          id: jobId,
                          type: "shell",
                          metadata: { sessionId: child.id },
                          run: Deferred.await(gate).pipe(Effect.as("ok")),
                        })
                        continue
                      }

                      if (action === "delivery") {
                        const gate = yield* Deferred.make<void>()
                        gates.push(gate)
                        yield* runState.trackDelivery(child.id, Deferred.await(gate))
                        continue
                      }

                      yield* runState.cancel(root.id)
                    }

                    for (const gate of gates) {
                      yield* Deferred.succeed(gate, undefined).pipe(Effect.ignore)
                    }
                    const exits = yield* Effect.forEach(fibers, (f) => Fiber.join(f), { concurrency: "unbounded" })
                    for (const ex of exits) {
                      if (Exit.isFailure(ex)) {
                        // Only expected interruption or Session.BusyError are permissible; never arbitrary failures or defects
                        const isExpected = ex.cause.reasons.every(
                          (r) =>
                            Cause.isInterruptReason(r) ||
                            (Cause.isFailReason(r) && r.error instanceof Session.BusyError),
                        )
                        expect(isExpected).toBe(true)
                      }
                    }
                    yield* runState.cancel(root.id)

                    for (const jid of jobIds) {
                      const info = yield* jobs.get(jid)
                      expect(info).toBeDefined()
                      expect(info?.status === "completed" || info?.status === "cancelled").toBe(true)
                    }
                    expect(infraErrors).toEqual([])

                    const activityFrames = timeline.filter((e) => e.kind === "activity")
                    for (const frame of activityFrames) {
                      expect(frame.active).toBeGreaterThanOrEqual(0)
                    }
                    expect(yield* activity.activeCount(root.id)).toBe(0)
                    if (actions.some((a) => a !== "cancel_root")) {
                      expect(activityFrames.length).toBeGreaterThan(0)
                      expect(activityFrames.some((frame) => frame.active > 0)).toBe(true)
                    }
                    if (activityFrames.length > 0) {
                      expect(activityFrames[activityFrames.length - 1]!.active).toBe(0)
                    }
                  } finally {
                    for (const gate of gates) {
                      yield* Deferred.succeed(gate, undefined).pipe(Effect.ignore)
                    }
                    offErr()
                    off()
                  }
                }).pipe(Effect.provide(services)),
              )
            }),
            { seed: 128129, numRuns: 30 },
          ),
        )

        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
        expect(activity.diagnostics().activeRootCount).toBe(0)
        const runDiag = yield* runState.diagnostics()
        expect(runDiag.activeAdmissionCount).toBe(0)
        expect(runDiag.activeCancelOwnerCount).toBe(0)
        expect(runDiag.activeCancelScanCount).toBe(0)
      }),
  )

  it.instance(
    "publishes SessionStatus(idle) strictly before session.tree.activity active: 0 on completion, outer cancel, shell cancel, and ShellThenRun cancel",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const runState = yield* SessionRunState.Service
        const events = yield* EventV2Bridge.Service

        const assertIdleBeforeZero = (
          timeline: ReadonlyArray<
            | { readonly kind: "activity"; readonly sessionID: string; readonly active: number }
            | { readonly kind: "status"; readonly sessionID: string; readonly status: string }
          >,
          sessionID: SessionID,
        ) => {
          const zeroIndices: number[] = []
          for (let i = 0; i < timeline.length; i++) {
            const ev = timeline[i]!
            if (ev.kind === "activity" && ev.active === 0) zeroIndices.push(i)
          }
          const idleIdx = timeline.findLastIndex(
            (e) => e.kind === "status" && e.sessionID === sessionID && e.status === "idle",
          )
          expect(zeroIndices).toHaveLength(1)
          expect(idleIdx).toBeGreaterThan(-1)
          expect(idleIdx).toBeLessThan(zeroIndices[0]!)
        }

        // 1. Natural completion
        {
          const s = yield* sessions.create({ title: "order-complete" })
          const { timeline, off } = collectTreeEvents(events, s.id)
          try {
            yield* runState.ensureRunning(s.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult))
            yield* Effect.yieldNow
            assertIdleBeforeZero(timeline, s.id)
          } finally {
            off()
          }
        }

        // 2. Outer synchronous cancel while Running
        {
          const s = yield* sessions.create({ title: "order-cancel-run" })
          const started = yield* Deferred.make<void>()
          const { timeline, off } = collectTreeEvents(events, s.id)
          try {
            const f = yield* runState
              .ensureRunning(
                s.id,
                Effect.succeed(fallbackResult),
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
              )
              .pipe(Effect.forkChild)
            yield* Deferred.await(started).pipe(Effect.timeout("1 second"))
            const stopped = yield* runState.cancel(s.id)
            expect(stopped).toBe("Running")
            yield* Fiber.await(f)
            assertIdleBeforeZero(timeline, s.id)
          } finally {
            off()
          }
        }

        // 3. Outer synchronous cancel while Shell
        {
          const s = yield* sessions.create({ title: "order-cancel-shell" })
          const ready = yield* Latch.make(false)
          const { timeline, off } = collectTreeEvents(events, s.id)
          try {
            const f = yield* runState
              .startShell(
                s.id,
                Effect.succeed(fallbackResult),
                ready.open.pipe(Effect.andThen(Effect.never)),
                ready,
              )
              .pipe(Effect.forkChild)
            yield* ready.await.pipe(Effect.timeout("1 second"))
            const stopped = yield* runState.cancel(s.id)
            expect(stopped).toBe("Shell")
            yield* Fiber.await(f)
            assertIdleBeforeZero(timeline, s.id)
          } finally {
            off()
          }
        }

        // 4. Outer synchronous cancel while ShellThenRun
        {
          const s = yield* sessions.create({ title: "order-cancel-str" })
          const ready = yield* Latch.make(false)
          const { timeline, off } = collectTreeEvents(events, s.id)
          try {
            const sh = yield* runState
              .startShell(
                s.id,
                Effect.succeed(fallbackResult),
                ready.open.pipe(Effect.andThen(Effect.never)),
                ready,
              )
              .pipe(Effect.forkChild)
            yield* ready.await.pipe(Effect.timeout("1 second"))
            const queued = yield* runState
              .ensureRunning(s.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult))
              .pipe(Effect.forkChild)
            yield* Effect.yieldNow
            const stopped = yield* runState.cancel(s.id)
            expect(stopped).toBe("ShellThenRun")
            yield* Fiber.await(sh)
            yield* Fiber.await(queued)
            assertIdleBeforeZero(timeline, s.id)
          } finally {
            off()
          }
        }

        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }),
  )

  it.instance("Shell -> ShellThenRun -> Running promotion preserves active >= 1 with zero valley", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service

      const s = yield* sessions.create({ title: "zero-valley-str" })
      const shellReady = yield* Latch.make(false)
      const releaseShell = yield* Deferred.make<void>()
      const runStarted = yield* Deferred.make<void>()
      const releaseRun = yield* Deferred.make<void>()
      const { timeline, off } = collectTreeEvents(events, s.id)

      try {
        const sh = yield* runState
          .startShell(
            s.id,
            Effect.succeed(fallbackResult),
            shellReady.open.pipe(Effect.andThen(Deferred.await(releaseShell)), Effect.as(fallbackResult)),
            shellReady,
          )
          .pipe(Effect.forkChild)
        yield* shellReady.await.pipe(Effect.timeout("1 second"))

        const run = yield* runState
          .ensureRunning(
            s.id,
            Effect.succeed(fallbackResult),
            Deferred.succeed(runStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRun)),
              Effect.as(fallbackResult),
            ),
          )
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow

        yield* Deferred.succeed(releaseShell, undefined)
        yield* Deferred.await(runStarted).pipe(Effect.timeout("1 second"))
        yield* Deferred.succeed(releaseRun, undefined)
        yield* Fiber.await(sh)
        yield* Fiber.await(run)
        yield* Effect.yieldNow

        const counts = timeline.filter((e) => e.kind === "activity").map((e) => e.active)
        expect(counts.length).toBeGreaterThanOrEqual(4)
        for (let i = 0; i < counts.length - 1; i++) {
          expect(counts[i]).toBeGreaterThan(0)
        }
        expect(counts[counts.length - 1]).toBe(0)
      } finally {
        off()
      }
    }),
  )

  it.live("live 2-runner mutual cancel and self-cancel both execute, break cycles without deadlock, and leak zero edges", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      const runnerA = Runner.make<string>(scope, { ownerSessionID: "ses_cycle_a" })
      const runnerB = Runner.make<string>(scope, { ownerSessionID: "ses_cycle_b" })

      const aStarted = yield* Deferred.make<void>()
      const bStarted = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      let aCalledCancel = false
      let bCalledCancel = false

      const fa = yield* runnerA
        .ensureRunning(
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Deferred.succeed(aStarted, undefined)
              yield* Deferred.await(go)
              aCalledCancel = true
              yield* runnerB.cancel
              return "a"
            }),
          ),
          { onInterrupt: Effect.succeed("a-int") },
        )
        .pipe(Effect.forkChild)

      const fb = yield* runnerB
        .ensureRunning(
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Deferred.succeed(bStarted, undefined)
              yield* Deferred.await(go)
              bCalledCancel = true
              yield* runnerA.cancel
              return "b"
            }),
          ),
          { onInterrupt: Effect.succeed("b-int") },
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(aStarted).pipe(Effect.timeout("1 second"))
      yield* Deferred.await(bStarted).pipe(Effect.timeout("1 second"))
      yield* Deferred.succeed(go, undefined)

      yield* Effect.all([Fiber.await(fa), Fiber.await(fb)]).pipe(Effect.timeout("2 seconds"))
      expect(aCalledCancel).toBe(true)
      expect(bCalledCancel).toBe(true)
      expect(runnerA.busy).toBe(false)
      expect(runnerB.busy).toBe(false)

      // Self-cancel inside running work also breaks cycle cleanly
      const selfDone = yield* Deferred.make<void>()
      const fs = yield* runnerA
        .ensureRunning(
          Effect.gen(function* () {
            yield* Effect.uninterruptible(runnerA.cancel.pipe(Effect.andThen(Deferred.succeed(selfDone, undefined))))
            return "self"
          }),
          { onInterrupt: Effect.succeed("self-int") },
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(selfDone).pipe(Effect.timeout("1 second"))
      yield* Fiber.await(fs).pipe(Effect.timeout("2 seconds"))
      expect(runnerA.busy).toBe(false)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("beginPersistence completes real durable SQL writes uninterruptibly and suppresses post-commit listeners if cancelled", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const s = yield* sessions.create({ title: "persist-cancel-real" })

      const writeEntered = yield* Deferred.make<void>()
      const allowWriteFinish = yield* Deferred.make<void>()
      const listenerSeen: string[] = []
      const offListener = yield* events.listen((ev) =>
        Effect.sync(() => {
          if (ev.type === TestDurablePersistEvent.type) {
            listenerSeen.push((ev.data as { value: string }).value)
          }
        }),
      )

      yield* Effect.gen(function* () {
        const admission = yield* runState
          .withPromptAdmission(
            s.id,
            MessageID.make("msg_persist_cancel"),
            runState.beginPersistence(s.id, () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(writeEntered, undefined)
                yield* Deferred.await(allowWriteFinish)
                yield* events.publish(TestDurablePersistEvent, { id: `agg_cancel_${s.id}`, value: "cancelled-write" })
                return "written"
              }),
            ),
          )
          .pipe(Effect.exit, Effect.forkChild)

        yield* Deferred.await(writeEntered).pipe(Effect.timeout("1 second"))
        const cancelFiber = yield* runState.cancel(s.id).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Deferred.succeed(allowWriteFinish, undefined)

        const exit = yield* Fiber.await(admission).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.await(cancelFiber).pipe(Effect.timeout("2 seconds"))

        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(Exit.isFailure(exit.value)).toBe(true)
          if (Exit.isFailure(exit.value)) expect(Cause.hasInterruptsOnly(exit.value.cause)).toBe(true)
        }
        // Verify actual persisted SQLite row was committed by uninterruptible writeFiber while post-commit listener was suppressed
        const persistedRows = yield* database.db
          .select()
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, `agg_cancel_${s.id}`))
          .all()
          .pipe(Effect.orDie)
        expect(persistedRows).toHaveLength(1)
        expect(persistedRows[0]!.type).toBe(EventV2.versionedType(TestDurablePersistEvent.type, 1))
        expect((persistedRows[0]!.data as { readonly value: string }).value).toBe("cancelled-write")
        expect(listenerSeen).not.toContain("cancelled-write")

        // Uncancelled beginPersistence commits durable write AND flushes real async post-commit listener
        const okVal = yield* runState.withPromptAdmission(
          s.id,
          MessageID.make("msg_persist_ok"),
          runState.beginPersistence(s.id, () =>
            events.publish(TestDurablePersistEvent, { id: `agg_ok_${s.id}`, value: "ok-write" }).pipe(Effect.as("ok")),
          ),
        )
        expect(okVal).toBe("ok")
        expect(listenerSeen).toContain("ok-write")
      }).pipe(Effect.ensuring(offListener))
    }),
  )

  it.instance("replacement root runner and background shell started while descendant cancel is draining are both preserved", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const status = yield* SessionStatus.Service

      const root = yield* sessions.create({ title: "repl-root" })
      const child = yield* sessions.create({ parentID: root.id, title: "repl-child" })

      const childStarted = yield* Deferred.make<void>()
      const childCancelling = yield* Deferred.make<void>()
      const resumeChild = yield* Deferred.make<void>()
      const rootStarted = yield* Deferred.make<void>()
      const releaseRoot = yield* Deferred.make<void>()
      const replJobStarted = yield* Deferred.make<void>()
      const releaseReplJob = yield* Deferred.make<void>()

      const childFiber = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(childStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(childCancelling, undefined).pipe(Effect.andThen(Deferred.await(resumeChild))),
            ),
          ),
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(childStarted).pipe(Effect.timeout("1 second"))

      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(childCancelling).pipe(Effect.timeout("1 second"))

      // Fresh replacement root runner AND replacement root background shell start while child cancellation is draining
      const rootFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(rootStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRoot)),
            Effect.as(fallbackResult),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(rootStarted).pipe(Effect.timeout("1 second"))

      yield* jobs.start({
        id: "job_repl_root_shell",
        type: "shell",
        metadata: { sessionId: root.id },
        run: Deferred.succeed(replJobStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseReplJob)),
          Effect.as("repl-shell-ok"),
        ),
      })
      yield* Deferred.await(replJobStarted).pipe(Effect.timeout("1 second"))

      yield* Deferred.succeed(resumeChild, undefined)
      yield* Fiber.await(cancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))

      // Replacement root runner must remain busy and replacement root background shell must remain running
      expect((yield* status.get(root.id)).type).toBe("busy")
      expect((yield* jobs.get("job_repl_root_shell"))?.status).toBe("running")

      yield* Deferred.succeed(releaseRoot, undefined)
      yield* Deferred.succeed(releaseReplJob, undefined)
      yield* Fiber.await(rootFiber).pipe(Effect.timeout("2 seconds"))
      const waitedJob = yield* jobs.wait({ id: "job_repl_root_shell", timeout: 2_000 })
      expect(waitedJob.timedOut).toBe(false)
      expect(waitedJob.info?.status).toBe("completed")
      expect(waitedJob.info?.output).toBe("repl-shell-ok")
      expect((yield* status.get(root.id)).type).toBe("idle")
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("cross-directory cancel clears the original runner directory status map rather than the caller directory", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const status = yield* SessionStatus.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()

      const s = yield* sessions.create({ title: "cross-dir-cancel" })
      const dirACtx = currentCtx!
      const dirBCtx = { ...dirACtx, directory: `${dirACtx.directory}-other-dir` }

      const started = yield* Deferred.make<void>()
      const runInB = yield* runState
        .ensureRunning(
          s.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.provideService(InstanceRef, dirBCtx), Effect.forkChild)

      yield* Deferred.await(started).pipe(Effect.timeout("1 second"))
      expect((yield* status.get(s.id).pipe(Effect.provideService(InstanceRef, dirBCtx))).type).toBe("busy")

      // Cancel from directory A
      yield* runState.cancel(s.id).pipe(Effect.provideService(InstanceRef, dirACtx))
      yield* Fiber.await(runInB).pipe(Effect.timeout("2 seconds"))

      // Directory B's status projection MUST now be idle (not stuck busy)
      expect((yield* status.get(s.id).pipe(Effect.provideService(InstanceRef, dirBCtx))).type).toBe("idle")
    }),
  )

  it.instance("SessionRunState.cancel cascades across parent/child runners, background jobs, and deliveries", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service

      const root = yield* sessions.create({ title: "cascade-root" })
      const child = yield* sessions.create({ parentID: root.id, title: "cascade-child" })
      const grandchild = yield* sessions.create({ parentID: child.id, title: "cascade-grandchild" })

      const childStarted = yield* Deferred.make<void>()
      const gcDeliveryStarted = yield* Deferred.make<void>()
      const jobInterrupted = yield* Deferred.make<void>()

      const childRun = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(childStarted, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.forkChild)

      yield* jobs.start({
        id: "job_cascade_gc",
        type: "shell",
        metadata: { sessionId: grandchild.id },
        run: Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(jobInterrupted, undefined))),
      })

      yield* runState.trackDelivery(
        grandchild.id,
        Deferred.succeed(gcDeliveryStarted, undefined).pipe(Effect.andThen(Effect.never)),
      )

      yield* Deferred.await(childStarted).pipe(Effect.timeout("1 second"))
      yield* Deferred.await(gcDeliveryStarted).pipe(Effect.timeout("1 second"))
      expect(yield* activity.activeCount(root.id)).toBe(3)

      yield* runState.cancel(root.id)
      yield* Deferred.await(jobInterrupted).pipe(Effect.timeout("1 second"))
      yield* Fiber.await(childRun).pipe(Effect.timeout("1 second"))

      expect((yield* jobs.get("job_cascade_gc"))?.status).toBe("cancelled")
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("Permission and Question isolate workspace buckets, enforce single-winner replies, and preserve replacement buckets on cleanup", () =>
    Effect.gen(function* () {
      const permissions = yield* Permission.Service
      const questions = yield* Question.Service
      const sessions = yield* Session.Service

      const s = yield* sessions.create({ title: "perm-q-scope" })
      const wsA = WorkspaceV2.ID.make("wrk_scope_a")
      const wsB = WorkspaceV2.ID.make("wrk_scope_b")

      const askPerm = yield* provideWorkspace(
        wsA,
        permissions.ask({
          sessionID: s.id,
          permission: "bash",
          patterns: ["echo hi"],
          metadata: {},
          always: [],
          ruleset: [],
        }),
      ).pipe(Effect.exit, Effect.forkChild)

      yield* Effect.yieldNow
      const listA = yield* provideWorkspace(wsA, permissions.list())
      const listB = yield* provideWorkspace(wsB, permissions.list())
      expect(listA).toHaveLength(1)
      expect(listB).toHaveLength(0)

      const permID = listA[0]!.id
      const wrongWsReply = yield* provideWorkspace(wsB, permissions.reply({ requestID: permID, reply: "once" })).pipe(
        Effect.exit,
      )
      expect(Exit.isFailure(wrongWsReply)).toBe(true)

      const [r1, r2] = yield* Effect.all(
        [
          provideWorkspace(wsA, permissions.reply({ requestID: permID, reply: "once" })).pipe(Effect.exit),
          provideWorkspace(wsA, permissions.reply({ requestID: permID, reply: "reject" })).pipe(Effect.exit),
        ],
        { concurrency: "unbounded" },
      )
      expect([Exit.isSuccess(r1), Exit.isSuccess(r2)].filter(Boolean)).toHaveLength(1)

      // Start a replacement permission ask before the old ask finalizer settles: old finalizer must NOT wipe new bucket
      const askPerm2 = yield* provideWorkspace(
        wsA,
        permissions.ask({
          sessionID: s.id,
          permission: "bash",
          patterns: ["echo second"],
          metadata: {},
          always: [],
          ruleset: [],
        }),
      ).pipe(Effect.exit, Effect.forkChild)
      yield* Fiber.await(askPerm)
      yield* Effect.yieldNow
      const listAfterRepl = yield* provideWorkspace(wsA, permissions.list())
      expect(listAfterRepl).toHaveLength(1)
      yield* provideWorkspace(wsA, permissions.reply({ requestID: listAfterRepl[0]!.id, reply: "once" }))
      yield* Fiber.await(askPerm2)

      const askQ = yield* provideWorkspace(
        wsA,
        questions.ask({
          sessionID: s.id,
          questions: [{ question: "Proceed?", header: "Confirm", options: [{ label: "Yes", description: "go" }] }],
        }),
      ).pipe(Effect.exit, Effect.forkChild)

      yield* Effect.yieldNow
      const qListA = yield* provideWorkspace(wsA, questions.list())
      const qListB = yield* provideWorkspace(wsB, questions.list())
      expect(qListA).toHaveLength(1)
      expect(qListB).toHaveLength(0)

      const qID = qListA[0]!.id
      const [qr1, qr2] = yield* Effect.all(
        [
          provideWorkspace(wsA, questions.reply({ requestID: qID, answers: [["Yes"]] })).pipe(Effect.exit),
          provideWorkspace(wsA, questions.reject(qID)).pipe(Effect.exit),
        ],
        { concurrency: "unbounded" },
      )
      expect([Exit.isSuccess(qr1), Exit.isSuccess(qr2)].filter(Boolean)).toHaveLength(1)

      const askQ2 = yield* provideWorkspace(
        wsA,
        questions.ask({
          sessionID: s.id,
          questions: [{ question: "Again?", header: "Confirm", options: [{ label: "No", description: "stop" }] }],
        }),
      ).pipe(Effect.exit, Effect.forkChild)
      yield* Fiber.await(askQ)
      yield* Effect.yieldNow
      const qAfterRepl = yield* provideWorkspace(wsA, questions.list())
      expect(qAfterRepl).toHaveLength(1)
      yield* provideWorkspace(wsA, questions.reject(qAfterRepl[0]!.id))
      yield* Fiber.await(askQ2)
    }),
  )

  test("drainBarrierNode finalizes first (LIFO) flipping shuttingDown before producer teardown and never deadlocks with live leases", async () => {
    let sawShuttingDownInProducerFinalizer = false
    class ProducerProbe extends Context.Service<ProducerProbe, { readonly ok: true }>()("@test/ProducerProbe") {}
    const producerProbeNode = LayerNode.make({
      service: ProducerProbe,
      layer: Layer.effect(
        ProducerProbe,
        Effect.gen(function* () {
          const activity = yield* SessionTreeActivity.Service
          yield* Scope.addFinalizer(
            yield* Scope.Scope,
            Effect.sync(() => {
              sawShuttingDownInProducerFinalizer = activity.isShuttingDown()
            }),
          )
          return ProducerProbe.of({ ok: true })
        }),
      ),
      deps: [SessionTreeActivity.node],
    })

    const rt = ManagedRuntime.make(
      LayerNode.compile(
        LayerNode.group([
          SessionTreeActivity.node,
          producerProbeNode,
          SessionStatus.node,
          BackgroundJob.node,
          SessionRunState.node,
          Session.node,
          EventV2Bridge.node,
          Database.node,
          SessionTreeActivity.drainBarrierNode,
        ]),
        [[Database.node, Database.layerFromPath(":memory:")]],
      ),
    )

    const activity = await rt.runPromise(SessionTreeActivity.Service)
    await rt.runPromise(ProducerProbe)
    const rootID = SessionID.make("ses_barrier_dispose")
    // Hold a direct lease at disposal time: awaitAllDrains must NOT deadlock waiting for external lease release
    const directLease = activity.tryAcquireSync(rootID, rootID, { ancestors: [rootID] })!
    try {
      await Effect.runPromise(Effect.promise(() => rt.dispose()).pipe(Effect.timeout("2 seconds")))
      expect(sawShuttingDownInProducerFinalizer).toBe(true)
      expect(activity.isShuttingDown()).toBe(true)
      expect(activity.tryAcquireSync(rootID, rootID)).toBeUndefined()
    } finally {
      directLease.release()
    }
  })

  it.instance("fails closed when SessionRunState or BackgroundJob operations run inside an active SQL transaction", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const s = yield* sessions.create({ title: "sql-tx-guard" })

      const scope = yield* Scope.Scope
      const standaloneRunner = Runner.make<string>(scope)
      const results = yield* database.db.transaction(() =>
        Effect.all([
          runState.withPromptAdmission(s.id, undefined, Effect.void).pipe(Effect.exit),
          runState.ensureRunning(s.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult)).pipe(Effect.exit),
          runState.trackDelivery(s.id, Effect.void).pipe(Effect.exit),
          runState.cancel(s.id).pipe(Effect.exit),
          standaloneRunner.joinIfBusy().pipe(Effect.exit),
          jobs.start({ type: "test", run: Effect.succeed("x") }).pipe(Effect.exit),
        ]),
      )

      for (const exit of results) {
        expect(Exit.isFailure(exit as Exit.Exit<unknown, unknown>)).toBe(true)
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("supervised fiber retains activity credit until child-fiber interruption finalizers finish (no 0 -> 1 valley)", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const s = yield* sessions.create({ title: "child-fiber-finalizer" })
      const childReady = yield* Deferred.make<void>()
      const releaseDelivery = yield* Deferred.make<void>()
      const deliveryStarted = yield* Deferred.make<void>()
      const { timeline, off } = collectTreeEvents(events, s.id)

      try {
        yield* runState.ensureRunning(
          s.id,
          Effect.succeed(fallbackResult),
          Effect.gen(function* () {
            yield* Effect.forkChild(
              Deferred.succeed(childReady, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  runState.trackDelivery(
                    s.id,
                    Deferred.succeed(deliveryStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseDelivery))),
                  ),
                ),
              ),
            )
            yield* Deferred.await(childReady).pipe(Effect.timeout("1 second"), Effect.orDie)
            return fallbackResult
          }),
        )

        yield* Deferred.await(deliveryStarted).pipe(Effect.timeout("1 second"))
        expect(yield* activity.activeCount(s.id)).toBeGreaterThanOrEqual(1)
        yield* Deferred.succeed(releaseDelivery, undefined)
        yield* runState.cancel(s.id)

        const counts = timeline.filter((e) => e.kind === "activity").map((e) => e.active)
        expect(counts.length).toBeGreaterThanOrEqual(4)
        for (let i = 0; i < counts.length - 1; i++) {
          expect(counts[i]).toBeGreaterThan(0)
        }
        expect(counts[counts.length - 1]).toBe(0)
      } finally {
        off()
      }
    }),
  )

  it.instance("withPromptAdmission preserves enclosing ActiveDrainOwner graph so BackgroundJob self-wait breaks cycle without deadlock", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const s = yield* sessions.create({ title: "admission-cycle" })
      const jobId = `job_adm_cycle_${s.id}`

      yield* jobs.start({
        id: jobId,
        type: "shell",
        metadata: { sessionId: s.id },
        run: runState.withPromptAdmission(
          s.id,
          undefined,
          Effect.gen(function* () {
            const res = yield* jobs.wait({ id: jobId })
            return res.timedOut ? "cycle-broken" : "unexpected-drain"
          }),
        ),
      })

      const done = yield* jobs.wait({ id: jobId, timeout: 2_000 })
      expect(done.timedOut).toBe(false)
      expect(done.info?.status).toBe("completed")
      expect(done.info?.output).toBe("cycle-broken")
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("cancel catches late child-to-parent delivery even when root initially had zero runners, deliveries, or jobs", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const status = yield* SessionStatus.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "late-del-root" })
      const child1 = yield* sessions.create({ parentID: root.id, title: "late-del-child-1" })
      const child2 = yield* sessions.create({ parentID: root.id, title: "late-del-child-2" })

      const child1Started = yield* Deferred.make<void>()
      const child2Started = yield* Deferred.make<void>()
      const cancelActive = yield* Deferred.make<void>()
      const resumeChild2 = yield* Deferred.make<void>()
      const releaseChild1 = yield* Deferred.make<void>()
      const child1DeliveryAttempted = yield* Deferred.make<void>()
      let lateDeliveryRan = false

      // Child 2 synchronizes cancel(root.id) being actively in flight before Child 1 publishes a late root delivery
      const child2Fiber = yield* runState
        .ensureRunning(
          child2.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(child2Started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(cancelActive, undefined).pipe(Effect.andThen(Deferred.await(resumeChild2))),
            ),
          ),
        )
        .pipe(Effect.forkChild)

      // Child 1 finishes normally while cancel(root.id) is active and attempts a late delivery back to root
      const child1Fiber = yield* runState
        .ensureRunning(
          child1.id,
          Effect.succeed(fallbackResult),
          Effect.uninterruptible(
            Deferred.succeed(child1Started, undefined).pipe(
              Effect.andThen(Deferred.await(releaseChild1)),
              Effect.andThen(
                runState.trackDelivery(
                  root.id,
                  Effect.sync(() => {
                    lateDeliveryRan = true
                  }).pipe(
                    Effect.andThen(
                      runState.withPromptAdmission(
                        root.id,
                        MessageID.make("msg_late_child_delivery"),
                        runState.ensureRunning(root.id, Effect.succeed(fallbackResult), Effect.never).pipe(Effect.asVoid),
                      ),
                    ),
                  ),
                ),
              ),
              Effect.andThen(Deferred.succeed(child1DeliveryAttempted, undefined)),
              Effect.as(fallbackResult),
            ),
          ),
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(child1Started).pipe(Effect.timeout("1 second"))
      yield* Deferred.await(child2Started).pipe(Effect.timeout("1 second"))
      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(cancelActive).pipe(Effect.timeout("1 second"))

      // Release child 1 to attempt late delivery while cancel(root.id) is actively running; must be rejected before start
      yield* Deferred.succeed(releaseChild1, undefined)
      yield* Deferred.await(child1DeliveryAttempted).pipe(Effect.timeout("1 second"))
      yield* Deferred.succeed(resumeChild2, undefined)

      const cancelExit = yield* Fiber.await(cancelFiber).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isSuccess(cancelExit)).toBe(true)
      yield* Fiber.await(child1Fiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(child2Fiber).pipe(Effect.timeout("2 seconds"))

      expect(lateDeliveryRan).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect((yield* status.get(root.id)).type).toBe("idle")
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("failed ShellThenRun promotion (throwing publishSync during acquireLease) settles caller cleanly without wedging runner", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const status = yield* SessionStatus.Service
      const activity = yield* SessionTreeActivity.Service
      const s = yield* sessions.create({ title: "shell-promote-throw" })

      const shellReady = yield* Latch.make(false)
      const releaseShell = yield* Deferred.make<void>()

      const sh = yield* runState
        .startShell(
          s.id,
          Effect.succeed(fallbackResult),
          shellReady.open.pipe(Effect.andThen(Deferred.await(releaseShell)), Effect.as(fallbackResult)),
          shellReady,
        )
        .pipe(Effect.forkChild)
      yield* shellReady.await.pipe(Effect.timeout("1 second"))

      const queued = yield* runState
        .ensureRunning(s.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult))
        .pipe(Effect.exit, Effect.forkChild)
      yield* Effect.yieldNow

      const origPublish = events.publishSync
      let failOnce = true
      try {
        ;(events as { publishSync: typeof events.publishSync }).publishSync = ((def, data, opts) => {
          if (failOnce && def.type === SessionTreeActivityEvent.Activity.type) {
            failOnce = false
            throw new Error("boom-promote-acquire")
          }
          return origPublish(def, data, opts)
        }) as typeof events.publishSync

        yield* Deferred.succeed(releaseShell, undefined)
        yield* Fiber.await(sh).pipe(Effect.timeout("2 seconds"))
        const queuedExit = yield* Fiber.await(queued).pipe(Effect.timeout("2 seconds"))
        expect(Exit.isSuccess(queuedExit)).toBe(true)
        if (Exit.isSuccess(queuedExit)) {
          expect(Exit.isFailure(queuedExit.value)).toBe(true)
        }
      } finally {
        ;(events as { publishSync: typeof events.publishSync }).publishSync = origPublish
      }

      expect(yield* activity.activeCount(s.id)).toBe(0)
      expect((yield* status.get(s.id)).type).toBe("idle")
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)

      // Runner must remain usable after failed promotion
      const recovered = yield* runState.ensureRunning(
        s.id,
        Effect.succeed(fallbackResult),
        Effect.succeed(fallbackResult),
      )
      expect(recovered).toBe(fallbackResult)
      yield* Effect.yieldNow
      expect(yield* activity.activeCount(s.id)).toBe(0)
    }),
  )

  it.instance("cross-directory busyRunnerBySession prevents concurrent execution while Runner A suspends inside onBusy", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()

      const s = yield* sessions.create({ title: "cross-dir-onbusy-race" })
      const dirACtx = currentCtx!
      const dirBCtx = { ...dirACtx, directory: `${dirACtx.directory}-race-b` }

      const busyHookEntered = yield* Deferred.make<void>()
      const releaseBusyHook = yield* Deferred.make<void>()
      const releaseWork = yield* Deferred.make<void>()
      let workExecutions = 0
      let pausedOnce = false

      const off = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== SessionStatus.Event.Status.type || pausedOnce) return
          const data = ev.data as { readonly sessionID: string; readonly status: { readonly type: string } }
          if (data.sessionID === s.id && data.status.type === "busy") {
            pausedOnce = true
            yield* Deferred.succeed(busyHookEntered, undefined)
            yield* Deferred.await(releaseBusyHook)
          }
        }),
      )

      yield* Effect.gen(function* () {
        const work = Effect.gen(function* () {
          workExecutions += 1
          yield* Deferred.await(releaseWork)
          return fallbackResult
        })
        const runA = yield* runState
          .ensureRunning(s.id, Effect.succeed(fallbackResult), work)
          .pipe(Effect.provideService(InstanceRef, dirACtx), Effect.forkChild)

        yield* Deferred.await(busyHookEntered).pipe(Effect.timeout("1 second"))

        // While Runner A is suspended in onBusy (before state commits Running), Runner B attempts ensureRunning
        const runB = yield* runState
          .ensureRunning(s.id, Effect.succeed(fallbackResult), work)
          .pipe(Effect.provideService(InstanceRef, dirBCtx), Effect.forkChild)
        yield* Effect.yieldNow

        yield* Deferred.succeed(releaseBusyHook, undefined)
        yield* Effect.yieldNow
        yield* Deferred.succeed(releaseWork, undefined)

        const [exitA, exitB] = yield* Effect.all([Fiber.await(runA), Fiber.await(runB)]).pipe(
          Effect.timeout("2 seconds"),
        )
        expect(Exit.isSuccess(exitA)).toBe(true)
        expect(Exit.isSuccess(exitB)).toBe(true)
        if (Exit.isSuccess(exitA)) expect(exitA.value).toBe(fallbackResult)
        if (Exit.isSuccess(exitB)) expect(exitB.value).toBe(fallbackResult)
        expect(workExecutions).toBe(1)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("Permission and Question settle pending ask deferreds even when a reply event listener defects", () =>
    Effect.gen(function* () {
      const permissions = yield* Permission.Service
      const questions = yield* Question.Service
      const sessions = yield* Session.Service
      const events = yield* EventV2Bridge.Service
      const s = yield* sessions.create({ title: "defect-reply-listener" })

      const off = yield* events.listen((ev) =>
        Effect.suspend(() => {
          if (ev.type === Permission.Event.Replied.type || ev.type === Question.Event.Rejected.type) {
            return Effect.die(new Error("listener-defect"))
          }
          return Effect.void
        }),
      )

      yield* Effect.gen(function* () {
        const askP = yield* permissions
          .ask({
            sessionID: s.id,
            permission: "bash",
            patterns: ["echo defect"],
            metadata: {},
            always: [],
            ruleset: [],
          })
          .pipe(Effect.exit, Effect.forkChild)
        yield* Effect.yieldNow
        const pList = yield* permissions.list()
        expect(pList).toHaveLength(1)
        yield* permissions.reply({ requestID: pList[0]!.id, reply: "once" }).pipe(Effect.exit)
        const pExit = yield* Fiber.await(askP).pipe(Effect.timeout("1 second"))
        expect(Exit.isSuccess(pExit)).toBe(true)

        const askQ = yield* questions
          .ask({
            sessionID: s.id,
            questions: [{ question: "Defect?", header: "Test", options: [{ label: "No", description: "no" }] }],
          })
          .pipe(Effect.exit, Effect.forkChild)
        yield* Effect.yieldNow
        const qList = yield* questions.list()
        expect(qList).toHaveLength(1)
        yield* questions.reject(qList[0]!.id).pipe(Effect.exit)
        const qExit = yield* Fiber.await(askQ).pipe(Effect.timeout("1 second"))
        expect(Exit.isSuccess(qExit)).toBe(true)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("fast startShell completion emits SessionStatus(idle) strictly before active: 0 without wedging Runner", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const status = yield* SessionStatus.Service
      const activity = yield* SessionTreeActivity.Service
      const s = yield* sessions.create({ title: "fast-shell-idle-order" })
      const { timeline, off } = collectTreeEvents(events, s.id)
      try {
        const res = yield* runState.startShell(s.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult))
        expect(res).toBe(fallbackResult)
        yield* Effect.yieldNow
        const zeroIndices: number[] = []
        for (let i = 0; i < timeline.length; i++) {
          const ev = timeline[i]!
          if (ev.kind === "activity" && ev.active === 0) zeroIndices.push(i)
        }
        const idleIdx = timeline.findLastIndex((e) => e.kind === "status" && e.sessionID === s.id && e.status === "idle")
        expect(zeroIndices).toHaveLength(1)
        expect(idleIdx).toBeGreaterThan(-1)
        expect(idleIdx).toBeLessThan(zeroIndices[0]!)
        expect(yield* activity.activeCount(s.id)).toBe(0)
        expect((yield* status.get(s.id)).type).toBe("idle")
        yield* runState.assertNotBusy(s.id)
      } finally {
        off()
      }
    }),
  )

  it.live("startShell participates in DrainGuard cycle detection (A.ensureRunning -> B.startShell -> A.ensureRunning)", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      const runnerA = Runner.make<string>(scope, { ownerSessionID: "ses_shell_cyc_a" })
      const runnerB = Runner.make<string>(scope, { ownerSessionID: "ses_shell_cyc_b" })

      const res = yield* runnerA.ensureRunning(
        runnerB
          .startShell(
            runnerA.ensureRunning(Effect.succeed("inner-a"), { onInterrupt: Effect.succeed("cycle-a") }),
            undefined,
            { onInterrupt: Effect.succeed("cycle-b") },
          )
          .pipe(Effect.catchTag("RunnerBusy", () => Effect.succeed("busy"))),
        { onInterrupt: Effect.succeed("int-a") },
      )
      expect(res).toBe("cycle-a")
      expect(runnerA.busy).toBe(false)
      expect(runnerB.busy).toBe(false)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("post-handoff withPromptAdmission caller receives onInterrupt fallback rather than raw fiber interrupt during cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const s = yield* sessions.create({ title: "post-handoff-fallback" })
      const started = yield* Deferred.make<void>()
      const expectedFallback = { info: { id: "msg_fallback_ok" } } as unknown as SessionV1.WithParts

      const caller = yield* runState
        .withPromptAdmission(
          s.id,
          MessageID.make("msg_post_handoff"),
          runState.ensureRunning(
            s.id,
            Effect.succeed(expectedFallback),
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Effect.sleep("30 millis")),
            ),
          ),
        )
        .pipe(Effect.exit, Effect.forkChild)

      yield* Deferred.await(started).pipe(Effect.timeout("1 second"))
      yield* runState.cancel(s.id)

      const outerExit = yield* Fiber.await(caller).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isSuccess(outerExit)).toBe(true)
      if (Exit.isSuccess(outerExit)) {
        expect(Exit.isSuccess(outerExit.value)).toBe(true)
        if (Exit.isSuccess(outerExit.value)) {
          expect(outerExit.value.value).toBe(expectedFallback)
        }
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("cyclic self-cancelling delivery converges cleanly without spinning", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const s = yield* sessions.create({ title: "cyclic-self-cancel-delivery" })
      const done = yield* Deferred.make<void>()

      yield* runState.trackDelivery(
        s.id,
        Effect.uninterruptible(
          runState.cancel(s.id).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.asVoid),
        ),
      )

      yield* Deferred.await(done).pipe(Effect.timeout("2 seconds"))
      yield* Effect.yieldNow
      expect(yield* activity.activeCount(s.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("replacement root background shell reusing an original cancelled job ID is preserved by token identity", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const root = yield* sessions.create({ title: "reuse-job-root" })
      const child = yield* sessions.create({ parentID: root.id, title: "reuse-job-child" })

      const reusedJobId = `job_reused_${root.id}`
      const origJobCancelled = yield* Deferred.make<void>()
      const childStarted = yield* Deferred.make<void>()
      const childCancelling = yield* Deferred.make<void>()
      const resumeChild = yield* Deferred.make<void>()
      const replStarted = yield* Deferred.make<void>()
      const releaseRepl = yield* Deferred.make<void>()

      // Original root job + child runner both active before cancel
      yield* jobs.start({
        id: reusedJobId,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(origJobCancelled, undefined))),
      })
      const childFiber = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(childStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(childCancelling, undefined).pipe(Effect.andThen(Deferred.await(resumeChild))),
            ),
          ),
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(childStarted).pipe(Effect.timeout("1 second"))
      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(origJobCancelled).pipe(Effect.timeout("1 second"))
      yield* Deferred.await(childCancelling).pipe(Effect.timeout("1 second"))

      // Independently start a replacement root shell REUSING the exact same job ID while child cancel is still draining
      yield* jobs.start({
        id: reusedJobId,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Deferred.succeed(replStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRepl)),
          Effect.as("reused-id-preserved"),
        ),
      })
      yield* Deferred.await(replStarted).pipe(Effect.timeout("1 second"))

      yield* Deferred.succeed(resumeChild, undefined)
      yield* Fiber.await(cancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))

      expect((yield* jobs.get(reusedJobId))?.status).toBe("running")
      yield* Deferred.succeed(releaseRepl, undefined)
      const finalJob = yield* jobs.wait({ id: reusedJobId, timeout: 2_000 })
      expect(finalJob.info?.status).toBe("completed")
      expect(finalJob.info?.output).toBe("reused-id-preserved")
    }),
  )

  it.instance("cross-directory replacement runner suppresses stale idle event from cancelling old directory runner", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()

      const s = yield* sessions.create({ title: "cross-dir-no-stale-idle" })
      const dirACtx = currentCtx!
      const dirBCtx = { ...dirACtx, directory: `${dirACtx.directory}-repl-b` }

      const aStarted = yield* Deferred.make<void>()
      const aCancelling = yield* Deferred.make<void>()
      const resumeA = yield* Deferred.make<void>()
      const bStarted = yield* Deferred.make<void>()
      const releaseB = yield* Deferred.make<void>()
      let idleWhileBActive = false
      let bActive = false

      const off = events.onPublishedSync((ev) => {
        if (ev.type === SessionStatus.Event.Status.type) {
          const data = ev.data as { readonly sessionID: string; readonly status: { readonly type: string } }
          if (data.sessionID === s.id && data.status.type === "idle" && bActive) {
            idleWhileBActive = true
          }
        }
      })

      try {
        const runA = yield* runState
          .ensureRunning(
            s.id,
            Effect.succeed(fallbackResult),
            Deferred.succeed(aStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(aCancelling, undefined).pipe(Effect.andThen(Deferred.await(resumeA))),
              ),
            ),
          )
          .pipe(Effect.provideService(InstanceRef, dirACtx), Effect.forkChild)
        yield* Deferred.await(aStarted).pipe(Effect.timeout("1 second"))

        const cancelA = yield* runState.cancel(s.id).pipe(Effect.provideService(InstanceRef, dirACtx), Effect.forkChild)
        yield* Deferred.await(aCancelling).pipe(Effect.timeout("1 second"))

        // Start replacement runner in Directory B while Directory A's cancel cleanup is paused
        const runB = yield* runState
          .ensureRunning(
            s.id,
            Effect.succeed(fallbackResult),
            Effect.sync(() => {
              bActive = true
            }).pipe(
              Effect.andThen(Deferred.succeed(bStarted, undefined)),
              Effect.andThen(Deferred.await(releaseB)),
              Effect.as(fallbackResult),
            ),
          )
          .pipe(Effect.provideService(InstanceRef, dirBCtx), Effect.forkChild)
        yield* Deferred.await(bStarted).pipe(Effect.timeout("1 second"))

        // Now let Directory A's cancel finish: it must NOT publish a stale idle event over EventV2 while B is busy
        yield* Deferred.succeed(resumeA, undefined)
        yield* Fiber.await(cancelA).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.await(runA).pipe(Effect.timeout("2 seconds"))
        expect(idleWhileBActive).toBe(false)

        bActive = false
        yield* Deferred.succeed(releaseB, undefined)
        yield* Fiber.await(runB).pipe(Effect.timeout("2 seconds"))
      } finally {
        off()
      }
    }),
  )

  it.instance("cross-runner joinIfBusy serializes with finishRun onIdle so a new prompt on Runner B is never lost", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()

      const s = yield* sessions.create({ title: "cross-runner-finish-join" })
      const dirACtx = currentCtx!
      const dirBCtx = { ...dirACtx, directory: `${dirACtx.directory}-finish-b` }
      const resultA = { info: { id: "msg_res_a" } } as unknown as SessionV1.WithParts
      const resultB = { info: { id: "msg_res_b" } } as unknown as SessionV1.WithParts

      const idleEntered = yield* Deferred.make<void>()
      const releaseIdle = yield* Deferred.make<void>()
      let pausedIdleOnce = false
      let ranB = false

      const off = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== SessionStatus.Event.Status.type || pausedIdleOnce) return
          const data = ev.data as { readonly sessionID: string; readonly status: { readonly type: string } }
          if (data.sessionID === s.id && data.status.type === "idle") {
            pausedIdleOnce = true
            yield* Deferred.succeed(idleEntered, undefined)
            yield* Deferred.await(releaseIdle)
          }
        }),
      )

      yield* Effect.gen(function* () {
        const runA = yield* runState
          .ensureRunning(s.id, Effect.succeed(fallbackResult), Effect.succeed(resultA))
          .pipe(Effect.provideService(InstanceRef, dirACtx), Effect.forkChild)

        yield* Deferred.await(idleEntered).pipe(Effect.timeout("1 second"))

        // While Runner A is paused inside finishRun's onIdle (state not yet Idle), Runner B submits new work
        const runB = yield* runState
          .ensureRunning(
            s.id,
            Effect.succeed(fallbackResult),
            Effect.sync(() => {
              ranB = true
              return resultB
            }),
          )
          .pipe(Effect.provideService(InstanceRef, dirBCtx), Effect.forkChild)
        yield* Effect.yieldNow

        yield* Deferred.succeed(releaseIdle, undefined)
        const [exitA, exitB] = yield* Effect.all([Fiber.await(runA), Fiber.await(runB)]).pipe(
          Effect.timeout("2 seconds"),
        )
        expect(Exit.isSuccess(exitA)).toBe(true)
        expect(Exit.isSuccess(exitB)).toBe(true)
        if (Exit.isSuccess(exitA)) expect(exitA.value).toBe(resultA)
        if (Exit.isSuccess(exitB)) expect(exitB.value).toBe(resultB)
        expect(ranB).toBe(true)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("cross-runner shell cycle terminates via onInterrupt without retry livelock", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()

      const s = yield* sessions.create({ title: "cross-runner-shell-cycle" })
      const dirACtx = currentCtx!
      const dirBCtx = { ...dirACtx, directory: `${dirACtx.directory}-shell-cyc-b` }
      const cycleFallback = { info: { id: "msg_shell_cycle_fallback" } } as unknown as SessionV1.WithParts

      const res = yield* runState
        .startShell(
          s.id,
          Effect.succeed(fallbackResult),
          runState
            .ensureRunning(s.id, Effect.succeed(cycleFallback), Effect.succeed(fallbackResult))
            .pipe(Effect.provideService(InstanceRef, dirBCtx)),
        )
        .pipe(Effect.provideService(InstanceRef, dirACtx), Effect.timeout("2 seconds"))

      expect(res).toBe(cycleFallback)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("original root background shell finishing naturally during cancel cannot resurrect cancelled root via same-session delivery", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const status = yield* SessionStatus.Service
      const activity = yield* SessionTreeActivity.Service

      const root = yield* sessions.create({ title: "orig-shell-resurrect-root" })
      const child = yield* sessions.create({ parentID: root.id, title: "orig-shell-resurrect-child" })

      const childStarted = yield* Deferred.make<void>()
      const cancelActive = yield* Deferred.make<void>()
      const resumeChild = yield* Deferred.make<void>()
      const origShellReady = yield* Deferred.make<void>()
      const releaseOrigShell = yield* Deferred.make<void>()
      const origShellAttempted = yield* Deferred.make<void>()
      let deliveryRan = false

      // Original root background shell exits naturally (uninterruptible) during cancel and tries to wake root
      yield* jobs.start({
        id: `job_orig_shell_${root.id}`,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Effect.uninterruptible(
          Deferred.succeed(origShellReady, undefined).pipe(
            Effect.andThen(Deferred.await(releaseOrigShell)),
            Effect.andThen(
              runState.trackDelivery(
                root.id,
                Effect.sync(() => {
                  deliveryRan = true
                }).pipe(
                  Effect.andThen(
                    runState.withPromptAdmission(
                      root.id,
                      MessageID.make("msg_orig_shell_wake"),
                      runState.ensureRunning(root.id, Effect.succeed(fallbackResult), Effect.never).pipe(Effect.asVoid),
                    ),
                  ),
                ),
              ),
            ),
            Effect.andThen(Deferred.succeed(origShellAttempted, undefined)),
            Effect.as("shell-finished"),
          ),
        ),
      })

      const childFiber = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(childStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(cancelActive, undefined).pipe(Effect.andThen(Deferred.await(resumeChild))),
            ),
          ),
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(origShellReady).pipe(Effect.timeout("1 second"))
      yield* Deferred.await(childStarted).pipe(Effect.timeout("1 second"))

      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(cancelActive).pipe(Effect.timeout("1 second"))

      // Original shell finishes naturally mid-cancel; same-session delivery must be rejected before start
      yield* Deferred.succeed(releaseOrigShell, undefined)
      yield* Deferred.await(origShellAttempted).pipe(Effect.timeout("1 second"))
      yield* Deferred.succeed(resumeChild, undefined)

      const cancelExit = yield* Fiber.await(cancelFiber).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isSuccess(cancelExit)).toBe(true)
      yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))

      expect(deliveryRan).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect((yield* status.get(root.id)).type).toBe("idle")
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("interrupting a foreground startShell caller stops the shell and releases its lease", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const status = yield* SessionStatus.Service
      const activity = yield* SessionTreeActivity.Service
      const s = yield* sessions.create({ title: "interrupt-shell-caller" })
      const ready = yield* Latch.make(false)

      const caller = yield* runState
        .startShell(s.id, Effect.succeed(fallbackResult), ready.open.pipe(Effect.andThen(Effect.never)), ready)
        .pipe(Effect.forkChild)

      yield* ready.await.pipe(Effect.timeout("1 second"))
      expect(yield* activity.activeCount(s.id)).toBe(1)

      yield* Fiber.interrupt(caller).pipe(Effect.timeout("2 seconds"))
      expect(yield* activity.activeCount(s.id)).toBe(0)
      expect((yield* status.get(s.id)).type).toBe("idle")
      yield* runState.assertNotBusy(s.id)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("cross-directory foreign-shell handoff preserves active >= 1 with zero false-zero valley", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()

      const s = yield* sessions.create({ title: "cross-dir-shell-handoff" })
      const dirACtx = currentCtx!
      const dirBCtx = { ...dirACtx, directory: `${dirACtx.directory}-shell-handoff-b` }
      const shellReady = yield* Latch.make(false)
      const releaseShell = yield* Deferred.make<void>()
      const runBStarted = yield* Deferred.make<void>()
      const releaseRunB = yield* Deferred.make<void>()
      const { timeline, off } = collectTreeEvents(events, s.id)

      try {
        const shellA = yield* runState
          .startShell(
            s.id,
            Effect.succeed(fallbackResult),
            shellReady.open.pipe(Effect.andThen(Deferred.await(releaseShell)), Effect.as(fallbackResult)),
            shellReady,
          )
          .pipe(Effect.provideService(InstanceRef, dirACtx), Effect.forkChild)
        yield* shellReady.await.pipe(Effect.timeout("1 second"))

        // Standalone ensureRunning in Directory B (no S1a admission) waits on Directory A's shell
        const runB = yield* runState
          .ensureRunning(
            s.id,
            Effect.succeed(fallbackResult),
            Deferred.succeed(runBStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRunB)),
              Effect.as(fallbackResult),
            ),
          )
          .pipe(Effect.provideService(InstanceRef, dirBCtx), Effect.forkChild)
        yield* Effect.yieldNow

        yield* Deferred.succeed(releaseShell, undefined)
        yield* Deferred.await(runBStarted).pipe(Effect.timeout("1 second"))
        yield* Deferred.succeed(releaseRunB, undefined)

        yield* Effect.all([Fiber.await(shellA), Fiber.await(runB)]).pipe(Effect.timeout("2 seconds"))
        yield* Effect.yieldNow

        const counts = timeline.filter((e) => e.kind === "activity").map((e) => e.active)
        expect(counts.length).toBeGreaterThanOrEqual(4)
        for (let i = 0; i < counts.length - 1; i++) {
          expect(counts[i]).toBeGreaterThan(0)
        }
        expect(counts[counts.length - 1]).toBe(0)
      } finally {
        off()
      }
    }),
  )

  it.instance("interrupting startShell caller while paused inside async onBusy cleans up shell and releases lease", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const status = yield* SessionStatus.Service
      const activity = yield* SessionTreeActivity.Service
      const s = yield* sessions.create({ title: "interrupt-shell-during-onbusy" })

      const busyEntered = yield* Deferred.make<void>()
      const releaseBusy = yield* Deferred.make<void>()
      let pausedOnce = false
      const off = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== SessionStatus.Event.Status.type || pausedOnce) return
          const data = ev.data as { readonly sessionID: string; readonly status: { readonly type: string } }
          if (data.sessionID === s.id && data.status.type === "busy") {
            pausedOnce = true
            yield* Deferred.succeed(busyEntered, undefined)
            yield* Deferred.await(releaseBusy)
          }
        }),
      )

      yield* Effect.gen(function* () {
        const caller = yield* runState
          .startShell(s.id, Effect.succeed(fallbackResult), Effect.never)
          .pipe(Effect.forkChild)
        yield* Deferred.await(busyEntered).pipe(Effect.timeout("1 second"))

        // Interrupt caller WHILE startShell is suspended inside onBusy, then unblock onBusy
        const interruptFiber = yield* Fiber.interrupt(caller).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Deferred.succeed(releaseBusy, undefined)
        yield* Fiber.await(interruptFiber).pipe(Effect.timeout("2 seconds"))

        expect(yield* activity.activeCount(s.id)).toBe(0)
        expect((yield* status.get(s.id)).type).toBe("idle")
        yield* runState.assertNotBusy(s.id)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.live("reentrant cancelDetailed inside onBusy revokes acquiring run and shell before spawning work", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      let workRan = false
      let idleCalls = 0
      let leaseActive = 0
      let slotReleasedChecks = 0
      let cancelResult: Runner.CancelResult | undefined
      let runner!: Runner.Runner<string>
      runner = Runner.make<string>(scope, {
        ownerSessionID: "ses_reentrant_acq",
        onIdle: Effect.sync(() => {
          idleCalls += 1
        }),
        onBusy: Effect.gen(function* () {
          cancelResult = yield* runner.cancelDetailed
        }),
        acquireLease: () => {
          leaseActive += 1
          return {
            onSlotReleased: () => {
              if (!runner.hasLiveWork) slotReleasedChecks += 1
            },
            release: () => {
              leaseActive -= 1
            },
          }
        },
      })

      const runRes = yield* runner.ensureRunning(
        Effect.sync(() => {
          workRan = true
          return "ran"
        }),
        { onInterrupt: Effect.succeed("cancelled-in-onbusy") },
      )
      expect(runRes).toBe("cancelled-in-onbusy")
      expect(cancelResult).toEqual({ tag: "Running", progressed: true })
      expect(workRan).toBe(false)
      expect(idleCalls).toBe(1)
      expect(leaseActive).toBe(0)
      expect(slotReleasedChecks).toBe(1)
      expect(runner.busy).toBe(false)

      const shellRes = yield* runner.startShell(
        Effect.sync(() => {
          workRan = true
          return "shell-ran"
        }),
        undefined,
        { onInterrupt: Effect.succeed("shell-cancelled-in-onbusy") },
      )
      expect(shellRes).toBe("shell-cancelled-in-onbusy")
      expect(cancelResult).toEqual({ tag: "Shell", progressed: true })
      expect(workRan).toBe(false)
      expect(idleCalls).toBe(2)
      expect(leaseActive).toBe(0)
      expect(slotReleasedChecks).toBe(2)
      expect(runner.busy).toBe(false)
    }),
  )

  it.live("cross-runner joinIfBusy while shell is paused inside async finishShell onIdle preserves zero-valley active >= 1", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      const idleEntered = yield* Deferred.make<void>()
      const releaseIdle = yield* Deferred.make<void>()
      const allReleased = yield* Deferred.make<void>()
      const timeline: Array<number | string> = []
      let active = 0
      let acquisitions = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        acquisitions += 1
        timeline.push(active)
        return {
          release: () => {
            active -= 1
            timeline.push(active)
            if (active === 0 && acquisitions >= 2) Deferred.doneUnsafe(allReleased, Exit.void)
          },
        }
      }

      const runnerA = Runner.make<string>(scope, {
        ownerSessionID: "ses_idle_handoff",
        acquireLease: acquire,
        onIdle: Effect.gen(function* () {
          timeline.push("idleA")
          yield* Deferred.succeed(idleEntered, undefined)
          yield* Deferred.await(releaseIdle)
        }),
      })
      const runnerB = Runner.make<string>(scope, {
        ownerSessionID: "ses_idle_handoff",
        onIdle: Effect.sync(() => {
          timeline.push("idleB")
        }),
      })

      const shellFiber = yield* runnerA.startShell(Effect.succeed("shell-done")).pipe(Effect.forkChild)
      yield* Deferred.await(idleEntered).pipe(Effect.timeout("1 second"))

      const workFiber = yield* runnerB
        .ensureRunning(Effect.succeed("run-done"), {
          acquireLease: () => (runnerA.busy ? "busy" : acquire()),
          onBusyElsewhere: () => {
            timeline.push("waitForA")
            return runnerA.joinIfBusy()
          },
        })
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseIdle, undefined)

      expect(yield* Fiber.join(shellFiber).pipe(Effect.timeout("2 seconds"))).toBe("shell-done")
      expect(yield* Fiber.join(workFiber).pipe(Effect.timeout("2 seconds"))).toBe("run-done")
      yield* Deferred.await(allReleased).pipe(Effect.timeout("2 seconds"))
      expect(active).toBe(0)
      const numericCounts = timeline.filter((x): x is number => typeof x === "number")
      const zeroIndices = numericCounts.flatMap((n, i) => (n === 0 ? [i] : []))
      expect(zeroIndices).toEqual([numericCounts.length - 1])
      expect(timeline.indexOf("idleB")).toBeGreaterThanOrEqual(0)
      expect(timeline.indexOf("idleB")).toBeLessThan(timeline.lastIndexOf(0))
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("trackDelivery fails explicitly when tree activity is shutting down instead of silently dropping work", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const s = yield* sessions.create({ title: "track-delivery-disposing" })

      // Trigger activity drain/shutdown without disposing the whole test runtime
      yield* activity.awaitAllDrains()
      expect(activity.isShuttingDown()).toBe(true)

      let ran = false
      const exit = yield* runState
        .trackDelivery(
          s.id,
          Effect.sync(() => {
            ran = true
          }),
        )
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(ran).toBe(false)
    }),
  )

  it.instance("synchronous re-entrant observer during tryAcquireSync sees busyRunnerBySession reserved and rejects concurrent second runner", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()

      const s = yield* sessions.create({ title: "reentrant-reserve" })
      const dirACtx = currentCtx!
      const dirBCtx = { ...dirACtx, directory: `${dirACtx.directory}-reentrant-b` }
      const gateA = yield* Deferred.make<void>()
      let concurrentOverlap = false
      let runnerAActive = false
      let reentrantStarted = false
      let reentrantFiber: Fiber.Fiber<SessionV1.WithParts, never> | undefined

      const services = yield* Effect.context<
        Session.Service | SessionRunState.Service | EventV2Bridge.Service | SessionTreeActivity.Service
      >()

      const off = events.onPublishedSync((event) => {
        if (
          !reentrantStarted &&
          event.type === SessionTreeActivityEvent.Activity.type &&
          (event.data as { readonly sessionID?: string; readonly active?: number }).sessionID === s.id &&
          (event.data as { readonly active?: number }).active === 1
        ) {
          reentrantStarted = true
          // Synchronously launch Runner B in dirB during Runner A's tryAcquireSync publication
          reentrantFiber = Effect.runFork(
            runState
              .ensureRunning(
                s.id,
                Effect.succeed(fallbackResult),
                Effect.sync(() => {
                  if (runnerAActive) concurrentOverlap = true
                  return fallbackResult
                }),
              )
              .pipe(Effect.provide(services), Effect.provideService(InstanceRef, dirBCtx)),
          )
        }
      })

      yield* Effect.gen(function* () {
        const fiberA = yield* runState
          .ensureRunning(
            s.id,
            Effect.succeed(fallbackResult),
            Effect.gen(function* () {
              runnerAActive = true
              yield* Deferred.await(gateA)
              runnerAActive = false
              return fallbackResult
            }),
          )
          .pipe(Effect.provideService(InstanceRef, dirACtx), Effect.forkChild)

        yield* Effect.yieldNow
        yield* Effect.sleep("20 millis")
        expect(reentrantStarted).toBe(true)
        expect(concurrentOverlap).toBe(false)

        yield* Deferred.succeed(gateA, undefined)
        yield* Fiber.join(fiberA).pipe(Effect.timeout("2 seconds"))
        if (reentrantFiber !== undefined) {
          yield* Fiber.join(reentrantFiber).pipe(Effect.timeout("2 seconds"))
        }
        expect(concurrentOverlap).toBe(false)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.live("same-runner ensureRunning arriving while finishShell is paused inside async onIdle preserves zero-valley active >= 1", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      const idleEntered = yield* Deferred.make<void>()
      const releaseIdle = yield* Deferred.make<void>()
      const allReleased = yield* Deferred.make<void>()
      const timeline: Array<number | string> = []
      let active = 0
      let acquisitions = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        acquisitions += 1
        timeline.push(active)
        return {
          release: () => {
            active -= 1
            timeline.push(active)
            if (active === 0 && acquisitions >= 2) Deferred.doneUnsafe(allReleased, Exit.void)
          },
        }
      }

      const runner = Runner.make<string>(scope, {
        ownerSessionID: "ses_same_runner_idle_handoff",
        acquireLease: acquire,
        onIdle: Effect.gen(function* () {
          timeline.push("idle")
          if (acquisitions === 1) {
            yield* Deferred.succeed(idleEntered, undefined)
            yield* Deferred.await(releaseIdle)
          }
        }),
      })

      const sh = yield* runner.startShell(Effect.succeed("shell-ok")).pipe(Effect.forkChild)
      yield* Deferred.await(idleEntered).pipe(Effect.timeout("1 second"))

      const nextRun = yield* runner.ensureRunning(Effect.succeed("run-ok")).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseIdle, undefined)

      expect(yield* Fiber.join(sh).pipe(Effect.timeout("2 seconds"))).toBe("shell-ok")
      expect(yield* Fiber.join(nextRun).pipe(Effect.timeout("2 seconds"))).toBe("run-ok")
      yield* Deferred.await(allReleased).pipe(Effect.timeout("2 seconds"))
      expect(active).toBe(0)
      const numericCounts = timeline.filter((x): x is number => typeof x === "number")
      const zeroIndices = numericCounts.flatMap((n, i) => (n === 0 ? [i] : []))
      expect(zeroIndices).toEqual([numericCounts.length - 1])
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("cancel preserves an independent replacement root shell when a descendant delivery queues a pending run behind it", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "root-repl-shell" })
      const child = yield* sessions.create({ title: "child-late-queue", parentID: root.id })

      const childStarted = yield* Deferred.make<void>()
      const childCleanupPaused = yield* Deferred.make<void>()
      const releaseChildCleanup = yield* Deferred.make<void>()
      const replShellEntered = yield* Deferred.make<void>()
      const releaseReplShell = yield* Deferred.make<void>()

      const childFiber = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Effect.acquireUseRelease(
            Deferred.succeed(childStarted, undefined),
            () => Effect.never,
            () =>
              Effect.gen(function* () {
                // Start an independent replacement root shell while child cleanup is draining,
                // then queue a descendant-originated pending run behind it (producing ShellThenRun).
                yield* Deferred.succeed(childCleanupPaused, undefined)
                yield* Deferred.await(releaseChildCleanup)
              }),
          ).pipe(Effect.as(fallbackResult)),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(childStarted).pipe(Effect.timeout("1 second"))

      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(childCleanupPaused).pipe(Effect.timeout("1 second"))

      // Independent replacement root shell (no cancel/descendant provenance)
      let replShellInterrupted = false
      const replShellFiber = yield* runState
        .startShell(
          root.id,
          Effect.sync(() => {
            replShellInterrupted = true
            return fallbackResult
          }),
          Effect.gen(function* () {
            yield* Deferred.succeed(replShellEntered, undefined)
            yield* Deferred.await(releaseReplShell)
            return fallbackResult
          }),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(replShellEntered).pipe(Effect.timeout("1 second"))

      // Descendant-originated pending run queued behind the independent replacement shell
      let queuedRunExecuted = false
      const descendantQueuedRun = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Effect.sync(() => {
            queuedRunExecuted = true
            return fallbackResult
          }),
        )
        .pipe(
          Effect.provideService(DrainGuard.ActiveDrainOwner, {
            ownerSessionID: child.id,
            creatorSessionID: child.id,
          }),
          Effect.forkChild,
        )
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseChildCleanup, undefined)

      yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(descendantQueuedRun).pipe(Effect.timeout("2 seconds"))

      // Descendant pending run must be cancelled while the independent replacement shell stays alive!
      expect(queuedRunExecuted).toBe(false)
      expect(replShellInterrupted).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBeGreaterThanOrEqual(1)

      yield* Deferred.succeed(releaseReplShell, undefined)
      expect(yield* Fiber.join(replShellFiber).pipe(Effect.timeout("2 seconds"))).toBe(fallbackResult)
      expect(replShellInterrupted).toBe(false)
      yield* Effect.yieldNow
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("pre-handoff self-cancellation inside a beginPersistence deferred post-commit listener interrupts before execution starts", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const s = yield* sessions.create({ title: "self-cancel-prehandoff" })
      let secondListenerRan = false
      let modelStarted = false

      const off1 = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== TestDurablePersistEvent.type) return
          const data = ev.data as { readonly value?: string }
          if (data.value === "self-cancel-trigger") {
            yield* runState.cancel(s.id)
          }
        }),
      )
      const off2 = yield* events.listen((ev) =>
        Effect.sync(() => {
          if (ev.type === TestDurablePersistEvent.type && (ev.data as { readonly value?: string }).value === "second-item") {
            secondListenerRan = true
          }
        }),
      )

      yield* Effect.gen(function* () {
        const exit = yield* runState
          .withPromptAdmission(
            s.id,
            MessageID.make("msg_self_cancel_pre"),
            Effect.gen(function* () {
              yield* runState.beginPersistence(s.id, () =>
                Effect.gen(function* () {
                  yield* events.publish(TestDurablePersistEvent, { id: `agg_sc1_${s.id}`, value: "self-cancel-trigger" })
                  yield* events.publish(TestDurablePersistEvent, { id: `agg_sc2_${s.id}`, value: "second-item" })
                }),
              )
              if (yield* runState.isAdmissionCancelled(s.id)) return yield* Effect.interrupt
              modelStarted = true
            }),
          )
          .pipe(Effect.exit)

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        }
        expect(secondListenerRan).toBe(false)
        expect(modelStarted).toBe(false)
      }).pipe(Effect.ensuring(off1.pipe(Effect.andThen(off2))))
    }),
  )

  it.live("successor startShell arriving while predecessor shell is paused inside async onIdle preserves zero-valley active >= 1", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      const idleEntered = yield* Deferred.make<void>()
      const releaseIdle = yield* Deferred.make<void>()
      const allReleased = yield* Deferred.make<void>()
      const timeline: Array<number | string> = []
      let active = 0
      let acquisitions = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        acquisitions += 1
        timeline.push(active)
        return {
          release: () => {
            active -= 1
            timeline.push(active)
            if (active === 0 && acquisitions >= 2) Deferred.doneUnsafe(allReleased, Exit.void)
          },
        }
      }

      const runner = Runner.make<string>(scope, {
        ownerSessionID: "ses_shell_shell_handoff",
        acquireLease: acquire,
        onIdle: Effect.gen(function* () {
          timeline.push("idle")
          if (acquisitions === 1) {
            yield* Deferred.succeed(idleEntered, undefined)
            yield* Deferred.await(releaseIdle)
          }
        }),
      })

      const sh1 = yield* runner.startShell(Effect.succeed("shell-1")).pipe(Effect.forkChild)
      yield* Deferred.await(idleEntered).pipe(Effect.timeout("1 second"))

      const sh2 = yield* runner.startShell(Effect.succeed("shell-2")).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseIdle, undefined)

      expect(yield* Fiber.join(sh1).pipe(Effect.timeout("2 seconds"))).toBe("shell-1")
      expect(yield* Fiber.join(sh2).pipe(Effect.timeout("2 seconds"))).toBe("shell-2")
      yield* Deferred.await(allReleased).pipe(Effect.timeout("2 seconds"))
      expect(active).toBe(0)
      const numericCounts = timeline.filter((x): x is number => typeof x === "number")
      const zeroIndices = numericCounts.flatMap((n, i) => (n === 0 ? [i] : []))
      expect(zeroIndices).toEqual([numericCounts.length - 1])
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("child onBusy listener calling cancel(parent) converges cleanly without exhausting cancel passes", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const parent = yield* sessions.create({ title: "parent-reentrant-cancel" })
      const child = yield* sessions.create({ title: "child-reentrant-cancel", parentID: parent.id })
      let childWorkRan = false
      let cancelTriggered = false

      const off = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (cancelTriggered || ev.type !== SessionStatus.Event.Status.type) return
          const data = ev.data as { readonly sessionID: string; readonly status: { readonly type: string } }
          if (data.sessionID === child.id && data.status.type === "busy") {
            cancelTriggered = true
            yield* runState.cancel(parent.id)
          }
        }),
      )

      yield* Effect.gen(function* () {
        const res = yield* runState
          .ensureRunning(
            child.id,
            Effect.succeed(fallbackResult),
            Effect.sync(() => {
              childWorkRan = true
              return fallbackResult
            }),
          )
          .pipe(Effect.timeout("2 seconds"))
        expect(res).toBe(fallbackResult)
        expect(cancelTriggered).toBe(true)
        expect(childWorkRan).toBe(false)
        expect(yield* activity.activeCount(parent.id)).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("withPromptAdmission revalidates single-instance disposal after resolveTree while SessionTreeActivity stays live", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()
      const isolatedCtx = { ...currentCtx!, directory: `${currentCtx!.directory}-dispose-recheck` }
      const s = yield* sessions.create({ title: "admission-dispose-recheck" })

      const activitySeen: number[] = []
      const off = events.onPublishedSync((ev) => {
        if (ev.type !== SessionTreeActivityEvent.Activity.type) return
        const data = ev.data as { readonly sessionID?: string; readonly active?: number }
        if (data.sessionID === s.id && typeof data.active === "number") activitySeen.push(data.active)
      })

      const origResolveTree = activity.resolveTree
      let enteredWork = false
      ;(activity as { resolveTree: typeof activity.resolveTree }).resolveTree = (sid) =>
        origResolveTree(sid).pipe(
          Effect.tap(() => Effect.promise(() => InstanceRegistry.disposeInstance(isolatedCtx.directory))),
        )

      try {
        const exit = yield* runState
          .withPromptAdmission(
            s.id,
            MessageID.make("msg_adm_dispose"),
            Effect.sync(() => {
              enteredWork = true
            }),
          )
          .pipe(Effect.provideService(InstanceRef, isolatedCtx), Effect.exit)
        expect(activity.isShuttingDown()).toBe(false)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        }
        expect(enteredWork).toBe(false)
        expect(activitySeen).toEqual([])
        expect(yield* activity.activeCount(s.id)).toBe(0)
      } finally {
        off()
        ;(activity as { resolveTree: typeof activity.resolveTree }).resolveTree = origResolveTree
      }
    }),
  )

  it.live("shouldReArm calling runner.cancelDetailed does not deadlock, skips re-arm, and releases lease cleanly", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      let runs = 0
      let idleCalls = 0
      let leaseActive = 0
      let cancelRes: Runner.CancelResult | undefined
      let runner!: Runner.Runner<string>
      runner = Runner.make<string>(scope, {
        ownerSessionID: "ses_rearm_self_cancel",
        acquireLease: () => {
          leaseActive += 1
          return {
            release: () => {
              leaseActive -= 1
            },
          }
        },
        onIdle: Effect.sync(() => {
          idleCalls += 1
        }),
        shouldReArm: Effect.gen(function* () {
          cancelRes = yield* runner.cancelDetailed
          // Return true even after self-cancelling: finishRun must NOT spawn a successor run
          return true
        }),
      })

      const res = yield* runner
        .ensureRunning(
          Effect.sync(() => {
            runs += 1
            return `run-${runs}`
          }),
          { onInterrupt: Effect.succeed("cancelled-in-rearm") },
        )
        .pipe(Effect.timeout("2 seconds"))
      yield* Effect.yieldNow
      yield* Effect.sleep("10 millis")

      expect(res).toBe("cancelled-in-rearm")
      expect(runs).toBe(1)
      expect(cancelRes).toEqual({ tag: "Running", progressed: true })
      expect(idleCalls).toBe(1)
      expect(leaseActive).toBe(0)
      expect(runner.busy).toBe(false)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("replacement startShell arriving during cancelDetailed async onIdle preserves zero-valley active >= 1", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.Scope
      const shellStarted = yield* Deferred.make<void>()
      const idleEntered = yield* Deferred.make<void>()
      const releaseIdle = yield* Deferred.make<void>()
      const allReleased = yield* Deferred.make<void>()
      const timeline: Array<number | string> = []
      let active = 0
      let acquisitions = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        acquisitions += 1
        timeline.push(active)
        return {
          release: () => {
            active -= 1
            timeline.push(active)
            if (active === 0 && acquisitions >= 2) Deferred.doneUnsafe(allReleased, Exit.void)
          },
        }
      }

      const runner = Runner.make<string>(scope, {
        ownerSessionID: "ses_cancel_repl_shell",
        acquireLease: acquire,
        onIdle: Effect.gen(function* () {
          timeline.push("idle")
          if (acquisitions === 1) {
            yield* Deferred.succeed(idleEntered, undefined)
            yield* Deferred.await(releaseIdle)
          }
        }),
      })

      const sh1 = yield* runner
        .startShell(
          Deferred.succeed(shellStarted, undefined).pipe(Effect.andThen(Effect.never)),
          undefined,
          { onInterrupt: Effect.succeed("cancelled-1") },
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(shellStarted).pipe(Effect.timeout("1 second"))

      const cancelFiber = yield* runner.cancelDetailed.pipe(Effect.forkChild)
      yield* Deferred.await(idleEntered).pipe(Effect.timeout("1 second"))

      // Replacement startShell arrives while cancelDetailed is suspended inside idleIfCurrent
      const sh2 = yield* runner.startShell(Effect.succeed("shell-2")).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseIdle, undefined)

      expect(yield* Fiber.join(sh1).pipe(Effect.timeout("2 seconds"))).toBe("cancelled-1")
      expect(yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))).toEqual({ tag: "Shell", progressed: true })
      expect(yield* Fiber.join(sh2).pipe(Effect.timeout("2 seconds"))).toBe("shell-2")
      yield* Deferred.await(allReleased).pipe(Effect.timeout("2 seconds"))
      expect(active).toBe(0)
      const numericCounts = timeline.filter((x): x is number => typeof x === "number")
      const zeroIndices = numericCounts.flatMap((n, i) => (n === 0 ? [i] : []))
      expect(zeroIndices).toEqual([numericCounts.length - 1])
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("pre-handoff self-cancellation inside an S3 delivery deferred persistence listener completes descendant cancel cleanly", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const parent = yield* sessions.create({ title: "s3-self-cancel-parent" })
      const child = yield* sessions.create({ title: "s3-self-cancel-child", parentID: parent.id })
      const childStarted = yield* Deferred.make<void>()
      const deliveryDone = yield* Deferred.make<void>()
      let childCancelled = false
      let modelStarted = false

      const off = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== TestDurablePersistEvent.type) return
          if ((ev.data as { readonly value?: string }).value === "s3-self-cancel") {
            yield* runState.cancel(parent.id)
          }
        }),
      )

      yield* Effect.gen(function* () {
        const childFiber = yield* runState
          .ensureRunning(
            child.id,
            Effect.sync(() => {
              childCancelled = true
              return fallbackResult
            }),
            Deferred.succeed(childStarted, undefined).pipe(Effect.andThen(Effect.never)),
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(childStarted).pipe(Effect.timeout("1 second"))

        yield* runState.trackDelivery(
          parent.id,
          runState
            .withPromptAdmission(
              parent.id,
              MessageID.make("msg_s3_self_cancel"),
              Effect.gen(function* () {
                yield* runState.beginPersistence(parent.id, () =>
                  events.publish(TestDurablePersistEvent, { id: `agg_s3_${parent.id}`, value: "s3-self-cancel" }),
                )
                if (yield* runState.isAdmissionCancelled(parent.id)) return yield* Effect.interrupt
                modelStarted = true
              }),
            )
            .pipe(Effect.ensuring(Deferred.succeed(deliveryDone, undefined))),
        )

        yield* Deferred.await(deliveryDone).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.join(childFiber).pipe(Effect.timeout("2 seconds"))
        yield* Effect.yieldNow
        expect(childCancelled).toBe(true)
        expect(modelStarted).toBe(false)
        expect(yield* activity.activeCount(parent.id)).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("disposing admitting instance B while its admission joined foreign runner A finishes disposal without interrupting A", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()
      const ctxA = currentCtx!
      const ctxB = { ...ctxA, directory: `${ctxA.directory}-foreign-join-dispose-b` }
      const s = yield* sessions.create({ title: "foreign-join-dispose" })

      const runnerAStarted = yield* Deferred.make<void>()
      const releaseRunnerA = yield* Deferred.make<void>()
      let runnerAInterrupted = false

      const fiberA = yield* runState
        .ensureRunning(
          s.id,
          Effect.sync(() => {
            runnerAInterrupted = true
            return fallbackResult
          }),
          Effect.gen(function* () {
            yield* Deferred.succeed(runnerAStarted, undefined)
            yield* Deferred.await(releaseRunnerA)
            return fallbackResult
          }),
        )
        .pipe(Effect.provideService(InstanceRef, ctxA), Effect.forkChild)
      yield* Deferred.await(runnerAStarted).pipe(Effect.timeout("1 second"))

      // Instance B admits a prompt and joins instance A's running session
      const fiberB = yield* runState
        .withPromptAdmission(
          s.id,
          MessageID.make("msg_foreign_join_b"),
          runState.ensureRunning(s.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult)),
        )
        .pipe(Effect.provideService(InstanceRef, ctxB), Effect.exit, Effect.forkChild)
      yield* Effect.yieldNow
      yield* Effect.sleep("20 millis")

      // Disposing instance B MUST finish immediately while instance A keeps running untouched
      yield* Effect.promise(() => InstanceRegistry.disposeInstance(ctxB.directory)).pipe(Effect.timeout("2 seconds"))
      const exitB = yield* Fiber.await(fiberB).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isFailure(exitB) || Exit.isFailure(exitB.value)).toBe(true)
      expect(runnerAInterrupted).toBe(false)
      expect(yield* activity.activeCount(s.id)).toBe(1)

      yield* Deferred.succeed(releaseRunnerA, undefined)
      expect(yield* Fiber.join(fiberA).pipe(Effect.timeout("2 seconds"))).toBe(fallbackResult)
      expect(runnerAInterrupted).toBe(false)
      yield* Effect.yieldNow
      expect(yield* activity.activeCount(s.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("cross-runner joinIfBusy waiting on acquiringGate during self-cancelling onBusy -> async onIdle preserves zero-valley active >= 1", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const trace: Array<number> = []
      let busyOwner: Runner.Runner<string> | undefined
      const acquire = (owner: Runner.Runner<string>): Runner.AcquireLeaseResult => {
        if (busyOwner !== undefined && busyOwner !== owner && busyOwner.busy) return "busy"
        busyOwner = owner
        active += 1
        trace.push(active)
        return {
          release: () => {
            active -= 1
            trace.push(active)
            if (busyOwner === owner && !owner.hasLiveWork) busyOwner = undefined
          },
        }
      }

      const idleEntered = yield* Deferred.make<void>()
      const releaseIdle = yield* Deferred.make<void>()
      let runnerA!: Runner.Runner<string>
      runnerA = Runner.make<string>(scope, {
        acquireLease: () => acquire(runnerA),
        onBusy: Effect.suspend(() => runnerA.cancel).pipe(Effect.asVoid),
        onIdle: Deferred.succeed(idleEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseIdle))),
        onInterrupt: Effect.succeed("a-cancelled"),
      })
      let runnerB!: Runner.Runner<string>
      runnerB = Runner.make<string>(scope, {
        acquireLease: () => acquire(runnerB),
      })

      const fiberA = yield* runnerA.ensureRunning(Effect.succeed("a-ok")).pipe(Effect.forkChild)
      yield* Deferred.await(idleEntered).pipe(Effect.timeout("2 seconds"))

      // Runner B arrives without an admission lease while Runner A is paused inside async onIdle holding acquiringGate
      const fiberB = yield* runnerB
        .ensureRunning(Effect.succeed("b-ok"), {
          onBusyElsewhere: () => runnerA.joinIfBusy(),
        })
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Effect.sleep("15 millis")

      yield* Deferred.succeed(releaseIdle, undefined)
      expect(yield* Fiber.join(fiberA).pipe(Effect.timeout("2 seconds"))).toBe("a-cancelled")
      expect(yield* Fiber.join(fiberB).pipe(Effect.timeout("2 seconds"))).toBe("b-ok")
      yield* Scope.close(scope, Exit.void)

      // Zero-valley invariant: once active rises to 1, it must never dip to 0 until the final release
      expect(trace.length).toBeGreaterThanOrEqual(4)
      expect(trace[0]).toBe(1)
      expect(trace[trace.length - 1]).toBe(0)
      for (let i = 0; i < trace.length - 1; i++) {
        expect(trace[i]).toBeGreaterThanOrEqual(1)
      }
      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("two runners concurrently cancelling each other from async onIdle hooks never deadlock and release all leases", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }

      const aInIdle = yield* Deferred.make<void>()
      const bInIdle = yield* Deferred.make<void>()
      let runnerA!: Runner.Runner<string>
      let runnerB!: Runner.Runner<string>

      runnerA = Runner.make<string>(scope, {
        acquireLease: acquire,
        onInterrupt: Effect.succeed("a-cancelled"),
        onIdle: Deferred.succeed(aInIdle, undefined).pipe(
          Effect.andThen(Deferred.await(bInIdle)),
          Effect.andThen(Effect.suspend(() => runnerB.cancel)),
          Effect.asVoid,
        ),
      })
      runnerB = Runner.make<string>(scope, {
        acquireLease: acquire,
        onInterrupt: Effect.succeed("b-cancelled"),
        onIdle: Deferred.succeed(bInIdle, undefined).pipe(
          Effect.andThen(Deferred.await(aInIdle)),
          Effect.andThen(Effect.suspend(() => runnerA.cancel)),
          Effect.asVoid,
        ),
      })

      const [resA, resB] = yield* Effect.all(
        [runnerA.ensureRunning(Effect.succeed("a-done")), runnerB.ensureRunning(Effect.succeed("b-done"))],
        { concurrency: "unbounded" },
      ).pipe(Effect.timeout("2 seconds"))
      yield* Scope.close(scope, Exit.void)

      expect(["a-done", "a-cancelled"]).toContain(resA)
      expect(["b-done", "b-cancelled"]).toContain(resB)
      expect(runnerA.state._tag).toBe("Idle")
      expect(runnerB.state._tag).toBe("Idle")
      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("reentrant hook pending-only cancel of ShellThenRun lets a later ensureRunning queue on the live shell and release cleanly", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }

      const shellStarted = yield* Deferred.make<void>()
      const releaseShell = yield* Deferred.make<void>()
      const hookRan = yield* Deferred.make<void>()
      let firstRunExecuted = false

      const runnerA = Runner.make<string>(scope, {
        ownerSessionID: "ses_live_shell",
        acquireLease: acquire,
      })
      const runnerB = Runner.make<string>(scope, {
        acquireLease: acquire,
        onIdle: runnerA
          .cancelMatching((meta) => meta.creatorSessionID === "ses_child_cancel")
          .pipe(Effect.andThen(Deferred.succeed(hookRan, undefined)), Effect.asVoid),
      })

      const shellFiber = yield* runnerA
        .startShell(
          Deferred.succeed(shellStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseShell)),
            Effect.as("shell-done"),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(shellStarted).pipe(Effect.timeout("2 seconds"))

      // Queue a pending run tagged with creatorSessionID "ses_child_cancel" behind the live shell
      const childOwner: DrainGuard.DrainOwner = {
        ownerSessionID: "ses_child_cancel",
        creatorSessionID: "ses_child_cancel",
      }
      const firstPending = yield* runnerA
        .ensureRunning(
          Effect.sync(() => {
            firstRunExecuted = true
            return "first-run"
          }),
          { onInterrupt: Effect.succeed("first-cancelled") },
        )
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, childOwner), Effect.forkChild)
      yield* Effect.yieldNow
      yield* Effect.sleep("10 millis")

      // Runner B's onIdle hook cancels ONLY the pending run on runnerA while DrainGuard.InRunnerHook === true
      expect(yield* runnerB.ensureRunning(Effect.succeed("b-done")).pipe(Effect.timeout("2 seconds"))).toBe("b-done")
      yield* Deferred.await(hookRan).pipe(Effect.timeout("2 seconds"))
      expect(yield* Fiber.join(firstPending).pipe(Effect.timeout("2 seconds"))).toBe("first-cancelled")
      expect(firstRunExecuted).toBe(false)

      // A new independent ensureRunning must queue cleanly behind the still-live shell
      const secondPending = yield* runnerA.ensureRunning(Effect.succeed("second-run")).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Effect.sleep("10 millis")

      yield* Deferred.succeed(releaseShell, undefined)
      expect(yield* Fiber.join(shellFiber).pipe(Effect.timeout("2 seconds"))).toBe("shell-done")
      expect(yield* Fiber.join(secondPending).pipe(Effect.timeout("2 seconds"))).toBe("second-run")
      yield* Scope.close(scope, Exit.void)

      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("cross-instance target disposal during accepted S3 delivery publishes infrastructure error before releasing S3", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()
      const ctxA = currentCtx!
      const ctxB = { ...ctxA, directory: `${ctxA.directory}-s3-target-dispose-b` }
      const s = yield* sessions.create({ title: "s3-target-dispose" })

      const persistEntered = yield* Deferred.make<void>()
      const releasePersist = yield* Deferred.make<void>()
      const zeroObserved = yield* Deferred.make<void>()
      const timeline: Array<string> = []
      let sawInfraError = false

      const off = events.listenSync((ev) => {
        if (ev.type === SessionV1.Event.Error.type) {
          const data = ev.data as { readonly sessionID?: string; readonly error?: { readonly data?: { readonly ref?: string } } }
          if (data.sessionID === s.id && data.error?.data?.ref === Runner.RUNNER_INFRASTRUCTURE_ERROR_REF) {
            sawInfraError = true
            timeline.push("infra_error")
          }
          return
        }
        if (ev.type === SessionTreeActivityEvent.Activity.type) {
          const data = ev.data as { readonly rootID?: string; readonly active?: number }
          if (data.rootID === s.id && data.active === 0) {
            timeline.push("active_0")
            Deferred.doneUnsafe(zeroObserved, Exit.void)
          }
        }
      })

      yield* Effect.gen(function* () {
        // Admitted on source instance A, executing admission + persistence on target instance B
        yield* runState
          .trackDelivery(
            s.id,
            runState
              .withPromptAdmission(
                s.id,
                MessageID.make("msg_s3_target_dispose"),
                runState.beginPersistence(s.id, () =>
                  Deferred.succeed(persistEntered, undefined).pipe(Effect.andThen(Deferred.await(releasePersist))),
                ),
              )
              .pipe(Effect.provideService(InstanceRef, ctxB), Effect.asVoid),
          )
          .pipe(Effect.provideService(InstanceRef, ctxA))

        yield* Deferred.await(persistEntered).pipe(Effect.timeout("2 seconds"))
        // Dispose target instance B while the uninterruptible persistence writer is in flight
        const disposeFiber = yield* Effect.promise(() => InstanceRegistry.disposeInstance(ctxB.directory)).pipe(
          Effect.forkChild,
        )
        yield* Effect.yieldNow
        yield* Effect.sleep("15 millis")

        yield* Deferred.succeed(releasePersist, undefined)
        yield* Fiber.join(disposeFiber).pipe(Effect.timeout("2 seconds"))
        yield* Deferred.await(zeroObserved).pipe(Effect.timeout("2 seconds"))

        expect(sawInfraError).toBe(true)
        const errIdx = timeline.indexOf("infra_error")
        const zeroIdx = timeline.indexOf("active_0")
        expect(errIdx).toBeGreaterThanOrEqual(0)
        expect(zeroIdx).toBeGreaterThan(errIdx)
        expect(yield* activity.activeCount(s.id)).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.live("reentrant ensureRunning spawned synchronously during acquireLease publication preserves zero-valley active >= 1", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const trace: Array<number> = []
      let reentrantForked = false
      let successorFiber: Fiber.Fiber<string> | undefined
      const successorDone = yield* Deferred.make<string>()
      const idleEntered = yield* Deferred.make<void>()
      const releaseIdle = yield* Deferred.make<void>()
      let runner!: Runner.Runner<string>
      let firstRun = true

      runner = Runner.make<string>(scope, {
        acquireLease: () => {
          active += 1
          trace.push(active)
          if (!reentrantForked) {
            reentrantForked = true
            // Synchronously start a successor ensureRunning DURING acquireLease publication
            // before runner enters onBusy; grabPreSemaphoreHold must hold the provisional acquiringLifetime.
            successorFiber = Effect.runFork(
              runner.ensureRunning(Effect.succeed("successor-ok")).pipe(
                Effect.tap((v) => Deferred.succeed(successorDone, v)),
              ),
            )
          }
          return {
            release: () => {
              active -= 1
              trace.push(active)
            },
          }
        },
        onBusy: Effect.suspend(() => {
          if (!firstRun) return Effect.void
          firstRun = false
          return runner.cancel.pipe(Effect.asVoid)
        }),
        onIdle: Effect.suspend(() => {
          if (!reentrantForked || Deferred.isDoneUnsafe(idleEntered)) return Effect.void
          return Deferred.succeed(idleEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseIdle)))
        }),
        onInterrupt: Effect.succeed("first-cancelled"),
      })

      const firstFiber = yield* runner.ensureRunning(Effect.succeed("first-ok")).pipe(Effect.forkChild)
      yield* Deferred.await(idleEntered).pipe(Effect.timeout("2 seconds"))
      yield* Effect.yieldNow
      yield* Effect.sleep("15 millis")

      yield* Deferred.succeed(releaseIdle, undefined)
      expect(yield* Fiber.join(firstFiber).pipe(Effect.timeout("2 seconds"))).toBe("first-cancelled")
      expect(yield* Deferred.await(successorDone).pipe(Effect.timeout("2 seconds"))).toBe("successor-ok")
      if (successorFiber !== undefined) yield* Fiber.await(successorFiber).pipe(Effect.timeout("2 seconds"))
      yield* Scope.close(scope, Exit.void)

      // Zero-valley invariant: active must never dip to 0 until the successor finishes
      expect(trace.length).toBeGreaterThanOrEqual(4)
      expect(trace[0]).toBe(1)
      expect(trace[trace.length - 1]).toBe(0)
      for (let i = 0; i < trace.length - 1; i++) {
        expect(trace[i]).toBeGreaterThanOrEqual(1)
      }
      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("reentrant cancel triggered synchronously during withPromptAdmission publishSync cancels admitting prompt before work starts", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const s = yield* sessions.create({ title: "reentrant-adm-cancel" })

      const targetMsgID = MessageID.make("msg_reentrant_adm_cancel")
      let cancelTriggered = false
      let workEntered = false
      let cancelFiber: Fiber.Fiber<Runner.StateTag> | undefined
      const runtimeServices = yield* Effect.context<never>()

      const off = events.listenSync((ev) => {
        if (ev.type !== SessionTreeActivityEvent.Activity.type || cancelTriggered) return
        const data = ev.data as { readonly sessionID?: string; readonly messageID?: string }
        if (data.sessionID === s.id && data.messageID === targetMsgID) {
          cancelTriggered = true
          cancelFiber = Effect.runFork(runState.cancel(s.id).pipe(Effect.provideContext(runtimeServices)))
        }
      })

      yield* Effect.gen(function* () {
        const admFiber = yield* runState
          .withPromptAdmission(
            s.id,
            targetMsgID,
            Effect.sync(() => {
              workEntered = true
              return "should-not-run"
            }),
          )
          .pipe(Effect.forkChild)
        const exit = yield* Fiber.await(admFiber).pipe(Effect.timeout("2 seconds"))

        if (cancelFiber !== undefined) {
          yield* Fiber.await(cancelFiber).pipe(Effect.timeout("2 seconds"))
        }
        expect(cancelTriggered).toBe(true)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(workEntered).toBe(false)
        expect(yield* activity.activeCount(s.id)).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.instance("disposing an instance while a direct startShell is paused inside async onBusy awaits runner lease settlement before disposal completes", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()
      const ctxB = { ...currentCtx!, directory: `${currentCtx!.directory}-dispose-direct-shell-onbusy` }
      const s = yield* sessions.create({ title: "dispose-direct-shell-onbusy" })

      const busyEntered = yield* Deferred.make<void>()
      const releaseBusy = yield* Deferred.make<void>()
      let pausedOnce = false
      const off = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== SessionStatus.Event.Status.type || pausedOnce) return
          const data = ev.data as { readonly sessionID: string; readonly status: { readonly type: string } }
          if (data.sessionID === s.id && data.status.type === "busy") {
            pausedOnce = true
            yield* Deferred.succeed(busyEntered, undefined)
            yield* Deferred.await(releaseBusy)
          }
        }),
      )

      yield* Effect.gen(function* () {
        // Direct startShell (no S1a admission or S3 delivery) pauses inside async onBusy
        const shellFiber = yield* runState
          .startShell(s.id, Effect.succeed(fallbackResult), Effect.never)
          .pipe(Effect.provideService(InstanceRef, ctxB), Effect.forkChild)
        yield* Deferred.await(busyEntered).pipe(Effect.timeout("2 seconds"))
        expect(yield* activity.activeCount(s.id)).toBe(1)

        // Start instance disposal while startShell still holds its acquiring S1b lease in onBusy
        let disposalDone = false
        const disposeFiber = yield* Effect.promise(() => InstanceRegistry.disposeInstance(ctxB.directory))
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                disposalDone = true
              }),
            ),
            Effect.forkChild,
          )
        yield* Effect.yieldNow
        yield* Effect.sleep("25 millis")
        // Disposal must NOT finish while the shell still holds its S1b credit
        expect(disposalDone).toBe(false)
        expect(yield* activity.activeCount(s.id)).toBe(1)

        yield* Deferred.succeed(releaseBusy, undefined)
        yield* Fiber.await(disposeFiber).pipe(Effect.timeout("2 seconds"))
        expect(disposalDone).toBe(true)
        // Once disposal finishes, the runner's lease MUST already be released (active === 0)
        expect(yield* activity.activeCount(s.id)).toBe(0)
        yield* Fiber.await(shellFiber).pipe(Effect.timeout("2 seconds"))
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("detached same-session S3 delivery clears inherited ActivePromptAdmission so deferred self-cancel stops execution", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const s = yield* sessions.create({ title: "s3-clear-inherited-admission" })

      const deliveryDone = yield* Deferred.make<void>()
      const releaseOriginal = yield* Deferred.make<void>()
      let deliveryModelStarted = false

      const off = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== TestDurablePersistEvent.type) return
          if ((ev.data as { readonly value?: string }).value === "s3-same-session-self-cancel") {
            yield* runState.cancel(s.id)
          }
        }),
      )

      yield* Effect.gen(function* () {
        // Originating prompt admission on session s hands off to runner and dispatches a same-session S3 delivery
        const origFiber = yield* runState
          .withPromptAdmission(
            s.id,
            MessageID.make("msg_orig_same_session"),
            runState.ensureRunning(
              s.id,
              Effect.succeed(fallbackResult),
              Effect.gen(function* () {
                yield* runState.trackDelivery(
                  s.id,
                  runState
                    .withPromptAdmission(
                      s.id,
                      MessageID.make("msg_s3_same_session"),
                      Effect.gen(function* () {
                        yield* runState.beginPersistence(s.id, () =>
                          events.publish(TestDurablePersistEvent, {
                            id: `agg_same_${s.id}`,
                            value: "s3-same-session-self-cancel",
                          }),
                        )
                        if (yield* runState.isAdmissionCancelled(s.id)) return yield* Effect.interrupt
                        deliveryModelStarted = true
                      }),
                    )
                    .pipe(Effect.ensuring(Deferred.succeed(deliveryDone, undefined))),
                )
                yield* Deferred.await(releaseOriginal)
                return fallbackResult
              }),
            ),
          )
          .pipe(Effect.forkChild)

        yield* Deferred.await(deliveryDone).pipe(Effect.timeout("2 seconds"))
        yield* Deferred.succeed(releaseOriginal, undefined)
        yield* Fiber.await(origFiber).pipe(Effect.timeout("2 seconds"))
        yield* Effect.yieldNow

        expect(deliveryModelStarted).toBe(false)
        expect(yield* activity.activeCount(s.id)).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("reentrant cancel triggered synchronously during trackDelivery publishSync prevents delivery from starting", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const s = yield* sessions.create({ title: "reentrant-delivery-cancel" })

      let cancelTriggered = false
      let deliveryRan = false
      let cancelFiber: Fiber.Fiber<Runner.StateTag> | undefined
      const runtimeServices = yield* Effect.context<never>()

      const off = events.listenSync((ev) => {
        if (ev.type !== SessionTreeActivityEvent.Activity.type || cancelTriggered) return
        const data = ev.data as { readonly sessionID?: string; readonly active?: number }
        if (data.sessionID === s.id && data.active === 1) {
          cancelTriggered = true
          cancelFiber = Effect.runFork(runState.cancel(s.id).pipe(Effect.provideContext(runtimeServices)))
        }
      })

      yield* Effect.gen(function* () {
        yield* runState.trackDelivery(
          s.id,
          Effect.sync(() => {
            deliveryRan = true
          }),
        )
        if (cancelFiber !== undefined) {
          yield* Fiber.await(cancelFiber).pipe(Effect.timeout("2 seconds"))
        }
        yield* Effect.yieldNow
        expect(cancelTriggered).toBe(true)
        expect(deliveryRan).toBe(false)
        expect(yield* activity.activeCount(s.id)).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.instance("reentrant instance disposal during trackDelivery publishSync publishes infrastructure error and fails", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const currentCtx = yield* InstanceRef
      expect(currentCtx).toBeDefined()
      const ctxB = { ...currentCtx!, directory: `${currentCtx!.directory}-reentrant-delivery-dispose` }
      const s = yield* sessions.create({ title: "reentrant-delivery-dispose" })

      let disposeStarted = false
      let disposePromise: Promise<void> | undefined
      let deliveryRan = false
      const timeline: Array<string> = []

      const off = events.listenSync((ev) => {
        if (ev.type === SessionV1.Event.Error.type) {
          const data = ev.data as { readonly sessionID?: string; readonly error?: { readonly data?: { readonly ref?: string } } }
          if (data.sessionID === s.id && data.error?.data?.ref === Runner.RUNNER_INFRASTRUCTURE_ERROR_REF) {
            timeline.push("infra_error")
          }
          return
        }
        if (ev.type === SessionTreeActivityEvent.Activity.type) {
          const data = ev.data as { readonly sessionID?: string; readonly active?: number }
          if (data.sessionID === s.id && data.active === 1 && !disposeStarted) {
            disposeStarted = true
            disposePromise = InstanceRegistry.disposeInstance(ctxB.directory)
          }
          if (data.sessionID === s.id && data.active === 0) {
            timeline.push("active_0")
          }
        }
      })

      yield* Effect.gen(function* () {
        const exit = yield* runState
          .trackDelivery(
            s.id,
            Effect.sync(() => {
              deliveryRan = true
            }),
          )
          .pipe(Effect.provideService(InstanceRef, ctxB), Effect.exit)

        if (disposePromise !== undefined) {
          yield* Effect.promise(() => disposePromise!).pipe(Effect.timeout("2 seconds"))
        }
        expect(disposeStarted).toBe(true)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(deliveryRan).toBe(false)
        const errIdx = timeline.indexOf("infra_error")
        const zeroIdx = timeline.indexOf("active_0")
        expect(errIdx).toBeGreaterThanOrEqual(0)
        expect(zeroIdx).toBeGreaterThan(errIdx)
        expect(yield* activity.activeCount(s.id)).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.live("finishShell reports shell infrastructure error even when ShellThenRun promotes to Running", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const errors: Array<string> = []
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }

      const shellStarted = yield* Deferred.make<void>()
      const releaseShell = yield* Deferred.make<void>()
      const runner = Runner.make<string>(scope, {
        acquireLease: acquire,
        onError: (cause) =>
          Effect.sync(() => {
            errors.push(Runner.safeCausePretty(cause))
          }),
      })

      const shellFiber = yield* runner
        .startShell(
          Deferred.succeed(shellStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseShell)),
            Effect.andThen(Effect.die(new Error("shell-defect-during-promotion"))),
          ),
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(shellStarted).pipe(Effect.timeout("2 seconds"))

      const runFiber = yield* runner.ensureRunning(Effect.succeed("promoted-run-ok")).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Effect.sleep("10 millis")

      yield* Deferred.succeed(releaseShell, undefined)
      const shellExit = yield* Fiber.join(shellFiber).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isFailure(shellExit)).toBe(true)
      expect(yield* Fiber.join(runFiber).pipe(Effect.timeout("2 seconds"))).toBe("promoted-run-ok")
      yield* Scope.close(scope, Exit.void)

      expect(errors.length).toBe(1)
      expect(errors[0]).toContain("shell-defect-during-promotion")
      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("descendant uninterruptible cleanup calling ensureRunning on cancelling root behind independent replacement shell does not stall cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "root-no-stall-repl" })
      const child = yield* sessions.create({ title: "child-cleanup-call", parentID: root.id })

      const childStarted = yield* Deferred.make<void>()
      const childInCleanup = yield* Deferred.make<void>()
      const replShellEntered = yield* Deferred.make<void>()
      const releaseReplShell = yield* Deferred.make<void>()
      let descendantFollowupExecuted = false
      let replShellInterrupted = false

      const childFiber = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Effect.acquireUseRelease(
            Deferred.succeed(childStarted, undefined),
            () => Effect.never,
            () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(childInCleanup, undefined)
                yield* Deferred.await(replShellEntered)
                // Descendant uninterruptible cleanup calls ensureRunning(root) while independent
                // replacement shell is active on root; must reject immediately instead of stalling cancel.
                yield* runState.ensureRunning(
                  root.id,
                  Effect.succeed(fallbackResult),
                  Effect.sync(() => {
                    descendantFollowupExecuted = true
                    return fallbackResult
                  }),
                )
              }),
          ).pipe(Effect.as(fallbackResult)),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(childStarted).pipe(Effect.timeout("1 second"))

      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(childInCleanup).pipe(Effect.timeout("1 second"))

      const replShellFiber = yield* runState
        .startShell(
          root.id,
          Effect.sync(() => {
            replShellInterrupted = true
            return fallbackResult
          }),
          Effect.gen(function* () {
            yield* Deferred.succeed(replShellEntered, undefined)
            yield* Deferred.await(releaseReplShell)
            return fallbackResult
          }),
        )
        .pipe(Effect.forkChild)

      // Cancel MUST finish without waiting for releaseReplShell!
      yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))
      expect(descendantFollowupExecuted).toBe(false)
      expect(replShellInterrupted).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(1)

      yield* Deferred.succeed(releaseReplShell, undefined)
      yield* Fiber.join(replShellFiber).pipe(Effect.timeout("2 seconds"))
      yield* Effect.yieldNow
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("idle cancelMatching snapshots liveLifetimes inside SynchronizedRef.modify without sweeping a newly admitted replacement run", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }

      const work1Started = yield* Deferred.make<void>()
      const releaseWork1 = yield* Deferred.make<void>()
      const releaseWork2 = yield* Deferred.make<void>()
      let work2Completed = false

      const runner = Runner.make<string>(scope, {
        acquireLease: acquire,
        onInterrupt: Effect.succeed("cancelled"),
      })

      const f1 = yield* runner
        .ensureRunning(
          Deferred.succeed(work1Started, undefined).pipe(Effect.andThen(Deferred.await(releaseWork1)), Effect.as("r1")),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(work1Started).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.succeed(releaseWork1, undefined)
      expect(yield* Fiber.join(f1).pipe(Effect.timeout("2 seconds"))).toBe("r1")

      // Runner is Idle; run cancelMatching(() => true) concurrently with admitting a brand-new run 2
      const [cancelRes, f2] = yield* Effect.all([
        runner.cancelDetailed,
        runner
          .ensureRunning(
            Deferred.await(releaseWork2).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  work2Completed = true
                }),
              ),
              Effect.as("r2"),
            ),
          )
          .pipe(Effect.forkChild),
      ])
      expect(cancelRes.tag).toBe("Idle")
      yield* Deferred.succeed(releaseWork2, undefined)
      expect(yield* Fiber.join(f2).pipe(Effect.timeout("2 seconds"))).toBe("r2")
      expect(work2Completed).toBe(true)
      yield* Scope.close(scope, Exit.void)
      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("cancelMatching drains detached matching liveLifetimes behind non-matching replacement and shellOnly awaits shell lifetime.done", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }

      const runner = Runner.make<string>(scope, {
        acquireLease: acquire,
        onInterrupt: Effect.succeed("cancelled"),
      })

      // Part 1: detached matching lifetime remains in liveLifetimes (child fiber finalizer running)
      // after ref transitions to Idle and a non-matching replacement shell occupies ref.
      const detachedChildReady = yield* Deferred.make<void>()
      const detachedCleanupEntered = yield* Deferred.make<void>()
      const releaseDetachedCleanup = yield* Deferred.make<void>()
      const replShellEntered = yield* Deferred.make<void>()
      const releaseReplShell = yield* Deferred.make<void>()
      let replShellInterrupted = false

      const detachedOwner: DrainGuard.DrainOwner = { ownerSessionID: "child-detached" }
      const run1 = yield* runner
        .ensureRunning(
          Effect.gen(function* () {
            yield* Effect.acquireUseRelease(
              Deferred.succeed(detachedChildReady, undefined),
              () => Effect.never,
              () =>
                Deferred.succeed(detachedCleanupEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseDetachedCleanup)),
                ),
            ).pipe(Effect.forkChild)
            yield* Deferred.await(detachedChildReady)
            return "r1"
          }),
        )
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, detachedOwner), Effect.forkChild)

      yield* Deferred.await(detachedCleanupEntered).pipe(Effect.timeout("2 seconds"))
      expect(yield* Fiber.join(run1).pipe(Effect.timeout("2 seconds"))).toBe("r1")
      expect(runner.state._tag).toBe("Idle")
      expect(runner.hasLiveWork).toBe(true)

      const replShell = yield* runner
        .startShell(
          Deferred.succeed(replShellEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseReplShell)),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                replShellInterrupted = true
              }),
            ),
            Effect.as("repl"),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(replShellEntered).pipe(Effect.timeout("2 seconds"))
      expect(runner.state._tag).toBe("Shell")

      let cancelDone = false
      const cancelFiber = yield* runner
        .cancelMatching((m) => m.creatorSessionID === "child-detached")
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              cancelDone = true
            }),
          ),
          Effect.forkChild,
        )
      yield* Effect.sleep("20 millis")
      expect(cancelDone).toBe(false)
      expect(replShellInterrupted).toBe(false)

      yield* Deferred.succeed(releaseDetachedCleanup, undefined)
      const cancelRes = yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
      expect(cancelRes).toEqual({ tag: "Idle", progressed: true })
      expect(replShellInterrupted).toBe(false)
      expect(active).toBe(1)

      yield* Deferred.succeed(releaseReplShell, undefined)
      expect(yield* Fiber.join(replShell).pipe(Effect.timeout("2 seconds"))).toBe("repl")
      expect(active).toBe(0)

      // Part 2: shellOnly awaits action.shell.lifetime.done before returning while promoting non-matching pending run.
      const shellChildReady = yield* Deferred.make<void>()
      const shellCleanupEntered = yield* Deferred.make<void>()
      const releaseShellCleanup = yield* Deferred.make<void>()
      const shellEntered = yield* Deferred.make<void>()
      const shellOwner: DrainGuard.DrainOwner = { ownerSessionID: "child-shell-only" }

      const shellFiber = yield* runner
        .startShell(
          Effect.gen(function* () {
            yield* Effect.acquireUseRelease(
              Deferred.succeed(shellChildReady, undefined),
              () => Effect.never,
              () =>
                Deferred.succeed(shellCleanupEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseShellCleanup)),
                ),
            ).pipe(Effect.forkChild)
            yield* Deferred.await(shellChildReady)
            yield* Deferred.succeed(shellEntered, undefined)
            return yield* Effect.never
          }),
        )
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, shellOwner), Effect.forkChild)
      yield* Deferred.await(shellEntered).pipe(Effect.timeout("2 seconds"))

      const pendingRepl = yield* runner.ensureRunning(Effect.succeed("promoted-repl")).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(runner.state._tag).toBe("ShellThenRun")

      let shellOnlyDone = false
      const shellOnlyCancel = yield* runner
        .cancelMatching((m) => m.creatorSessionID === "child-shell-only")
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              shellOnlyDone = true
            }),
          ),
          Effect.forkChild,
        )
      yield* Deferred.await(shellCleanupEntered).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("20 millis")
      expect(shellOnlyDone).toBe(false)

      yield* Deferred.succeed(releaseShellCleanup, undefined)
      const shellOnlyRes = yield* Fiber.join(shellOnlyCancel).pipe(Effect.timeout("2 seconds"))
      expect(shellOnlyRes).toEqual({ tag: "ShellThenRun", progressed: true })
      expect(yield* Fiber.join(pendingRepl).pipe(Effect.timeout("2 seconds"))).toBe("promoted-repl")
      yield* Fiber.await(shellFiber).pipe(Effect.timeout("2 seconds"))
      yield* Scope.close(scope, Exit.void)
      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("dynamically re-evaluates derivedFromCancel across semaphore waits and queued PendingHandle lifetimes", () =>
    Effect.gen(function* () {
      // Part 1: Caller waiting on runner's SynchronizedRef semaphore while replacement shell runs
      // async onBusy becomes explicitly cancelled before entering modifyEffect -> rejectBusyJoin rejects dynamically.
      const scope = yield* Scope.make("parallel")
      let active = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }
      const onBusyEntered = yield* Deferred.make<void>()
      const releaseOnBusy = yield* Deferred.make<void>()
      const releaseShell = yield* Deferred.make<void>()
      let pendingWorkRan = false

      const runner = Runner.make<string>(scope, {
        acquireLease: acquire,
        onInterrupt: Effect.succeed("cancelled"),
      })

      const replShell = yield* runner
        .startShell(Deferred.await(releaseShell).pipe(Effect.as("repl-shell")), undefined, {
          onBusy: Deferred.succeed(onBusyEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseOnBusy))),
        })
        .pipe(Effect.forkChild)
      yield* Deferred.await(onBusyEntered).pipe(Effect.timeout("2 seconds"))

      let ownerCancelled = false
      const owner: DrainGuard.DrainOwner = {
        ownerSessionID: "ses-root",
        isExplicitlyCancelled: () => ownerCancelled,
      }
      const waiter = yield* runner
        .ensureRunning(
          Effect.sync(() => {
            pendingWorkRan = true
            return "stale-delivery-work"
          }),
          {
            rejectBusyJoin: () => owner.isExplicitlyCancelled?.() === true,
            onInterrupt: Effect.succeed("rejected-before-queue"),
          },
        )
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, owner), Effect.forkChild)

      // Flip owner cancelled AFTER waiter started waiting on ref's semaphore and BEFORE onBusy finishes
      yield* Effect.sleep("20 millis")
      ownerCancelled = true
      yield* Deferred.succeed(releaseOnBusy, undefined)

      expect(yield* Fiber.join(waiter).pipe(Effect.timeout("2 seconds"))).toBe("rejected-before-queue")
      expect(runner.state._tag).toBe("Shell")
      expect(pendingWorkRan).toBe(false)

      yield* Deferred.succeed(releaseShell, undefined)
      expect(yield* Fiber.join(replShell).pipe(Effect.timeout("2 seconds"))).toBe("repl-shell")
      yield* Scope.close(scope, Exit.void)
      expect(active).toBe(0)

      // Part 2: Pre-existing owner queues a PendingHandle behind an independent replacement shell
      // before drainDelivery marks it cancelled; dynamic RunnerLifetime.isDerivedFromCancel causes
      // cancelMatching to cancel the PendingHandle without disturbing the replacement shell.
      const scope2 = yield* Scope.make("parallel")
      const r2 = Runner.make<string>(scope2, {
        acquireLease: acquire,
        onInterrupt: Effect.succeed("cancelled"),
      })
      const r2ShellEntered = yield* Deferred.make<void>()
      const r2ReleaseShell = yield* Deferred.make<void>()
      let r2ShellInterrupted = false
      let r2PendingRan = false
      const r2Shell = yield* r2
        .startShell(
          Deferred.succeed(r2ShellEntered, undefined).pipe(
            Effect.andThen(Deferred.await(r2ReleaseShell)),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                r2ShellInterrupted = true
              }),
            ),
            Effect.as("r2-shell"),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(r2ShellEntered).pipe(Effect.timeout("2 seconds"))

      let lateOwnerCancelled = false
      const lateOwner: DrainGuard.DrainOwner = {
        ownerSessionID: "ses-root",
        isExplicitlyCancelled: () => lateOwnerCancelled,
      }
      const r2Pending = yield* r2
        .ensureRunning(
          Effect.sync(() => {
            r2PendingRan = true
            return "r2-pending"
          }),
        )
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, lateOwner), Effect.forkChild)
      yield* Effect.yieldNow
      expect(r2.state._tag).toBe("ShellThenRun")

      lateOwnerCancelled = true
      const r2CancelRes = yield* r2.cancelMatching((m) => m.derivedFromCancel)
      expect(r2CancelRes).toEqual({ tag: "ShellThenRun", progressed: true })
      expect(yield* Fiber.join(r2Pending).pipe(Effect.timeout("2 seconds"))).toBe("cancelled")
      expect(r2PendingRan).toBe(false)
      expect(r2ShellInterrupted).toBe(false)
      yield* Deferred.succeed(r2ReleaseShell, undefined)
      expect(yield* Fiber.join(r2Shell).pipe(Effect.timeout("2 seconds"))).toBe("r2-shell")
      yield* Scope.close(scope2, Exit.void)

      // Part 3: Full SessionRunState — trackDelivery + buildHooks.rejectBusyJoin dynamically
      // observe enclosing owner cancellation while an independent replacement shell runs on root.
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "root-dyn-derived" })
      const child = yield* sessions.create({ title: "child-dyn-derived", parentID: root.id })

      const childStarted = yield* Deferred.make<void>()
      const childInCleanup = yield* Deferred.make<void>()
      const replEntered = yield* Deferred.make<void>()
      const releaseRepl = yield* Deferred.make<void>()
      const deliveryStarted = yield* Deferred.make<void>()
      const deliveryFinished = yield* Deferred.make<void>()
      const releaseChildCleanup = yield* Deferred.make<void>()
      let replInterrupted = false
      let deliveryWorkRan = false

      const childFiber = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Effect.acquireUseRelease(
            Deferred.succeed(childStarted, undefined),
            () => Effect.never,
            () =>
              Deferred.succeed(childInCleanup, undefined).pipe(
                Effect.andThen(Deferred.await(releaseChildCleanup)),
              ),
          ).pipe(Effect.as(fallbackResult)),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(childStarted).pipe(Effect.timeout("2 seconds"))

      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(childInCleanup).pipe(Effect.timeout("2 seconds"))

      const replFiber = yield* runState
        .startShell(
          root.id,
          Effect.sync(() => {
            replInterrupted = true
            return fallbackResult
          }),
          Effect.gen(function* () {
            yield* Deferred.succeed(replEntered, undefined)
            yield* Deferred.await(releaseRepl)
            return fallbackResult
          }),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(replEntered).pipe(Effect.timeout("2 seconds"))

      let outerCancelled = false
      const outerOwner: DrainGuard.DrainOwner = {
        ownerSessionID: root.id,
        isExplicitlyCancelled: () => outerCancelled,
      }
      // Track delivery BEFORE outerOwner is marked cancelled so DeliveryEntry captures live ownerRef
      yield* runState
        .trackDelivery(
          root.id,
          Effect.gen(function* () {
            yield* Deferred.succeed(deliveryStarted, undefined)
            outerCancelled = true
            yield* runState
              .ensureRunning(
                root.id,
                Effect.succeed(fallbackResult),
                Effect.sync(() => {
                  deliveryWorkRan = true
                  return fallbackResult
                }),
              )
              .pipe(Effect.ensuring(Deferred.succeed(deliveryFinished, undefined)))
          }),
        )
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, outerOwner))
      yield* Deferred.await(deliveryStarted).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.await(deliveryFinished).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.succeed(releaseChildCleanup, undefined)
      yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))
      expect(deliveryWorkRan).toBe(false)
      expect(replInterrupted).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(1)

      yield* Deferred.succeed(releaseRepl, undefined)
      yield* Fiber.join(replFiber).pipe(Effect.timeout("2 seconds"))
      yield* Effect.yieldNow
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("root background job committed by a cancelling runner is dynamically caught by SessionRunState.cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "root-bg-dyn-cancel" })

      const runEntered = yield* Deferred.make<void>()
      const jobCommitted = yield* Deferred.make<void>()
      const releaseRunCleanup = yield* Deferred.make<void>()

      const runFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Effect.acquireUseRelease(
            Deferred.succeed(runEntered, undefined),
            () => Effect.never,
            () =>
              Effect.gen(function* () {
                // Spawn a root background job from the cancelling runner AFTER cancel snapshotted origRootJobTokens
                yield* jobs.start({
                  id: "job_from_cancelling_root_runner",
                  type: "shell",
                  metadata: { sessionId: root.id },
                  run: Effect.never,
                })
                yield* Deferred.succeed(jobCommitted, undefined)
                yield* Deferred.await(releaseRunCleanup)
              }),
          ).pipe(Effect.as(fallbackResult)),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(runEntered).pipe(Effect.timeout("2 seconds"))

      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(jobCommitted).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.succeed(releaseRunCleanup, undefined)

      yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(runFiber).pipe(Effect.timeout("2 seconds"))
      expect((yield* jobs.get("job_from_cancelling_root_runner"))?.status).toBe("cancelled")
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("same-session uninterruptible shell cleanup calling ensureRunning after cancel swaps ref to Idle rejects immediately without deadlocking", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "root-shell-cleanup-idle" })

      const shellEntered = yield* Deferred.make<void>()
      let cleanupWorkRan = false

      const shellFiber = yield* runState
        .startShell(
          root.id,
          Effect.succeed(fallbackResult),
          Effect.acquireUseRelease(
            Deferred.succeed(shellEntered, undefined),
            () => Effect.never,
            () =>
              // Outer cancel already swapped ref to Idle, but shell.lifetime is still in liveLifetimes
              // (hasLiveWork === true); calling ensureRunning(root) here MUST reject instead of deadlocking!
              runState
                .ensureRunning(
                  root.id,
                  Effect.succeed(fallbackResult),
                  Effect.sync(() => {
                    cleanupWorkRan = true
                    return fallbackResult
                  }).pipe(Effect.andThen(Effect.never)),
                )
                .pipe(Effect.asVoid),
          ).pipe(Effect.as(fallbackResult)),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(shellEntered).pipe(Effect.timeout("2 seconds"))

      yield* runState.cancel(root.id).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(shellFiber).pipe(Effect.timeout("2 seconds"))
      expect(cleanupWorkRan).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("foreign joinIfBusy revalidates rejectBusyJoin and isPreHandoffCancelled inside SynchronizedRef.modify after acquiringGate", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }

      const onBusyEntered = yield* Deferred.make<void>()
      const releaseOnBusy = yield* Deferred.make<void>()
      const releaseRun = yield* Deferred.make<void>()

      const runner = Runner.make<string>(scope, {
        acquireLease: acquire,
        onInterrupt: Effect.succeed("cancelled"),
      })

      const runFiber = yield* runner
        .ensureRunning(Deferred.await(releaseRun).pipe(Effect.as("repl-run")), {
          onBusy: Deferred.succeed(onBusyEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseOnBusy))),
        })
        .pipe(Effect.forkChild)
      yield* Deferred.await(onBusyEntered).pipe(Effect.timeout("2 seconds"))

      let becameCancelled = false
      let handedOffCalled = false
      const joinFiber = yield* runner
        .joinIfBusy({
          onInterrupt: Effect.succeed("rejected-foreign-join"),
          rejectBusyJoin: () => becameCancelled,
          markHandedOff: () => {
            handedOffCalled = true
          },
        })
        .pipe(Effect.forkChild)

      yield* Effect.sleep("20 millis")
      becameCancelled = true
      yield* Deferred.succeed(releaseOnBusy, undefined)

      const joinRes = yield* Fiber.join(joinFiber).pipe(Effect.timeout("2 seconds"))
      expect(Option.isSome(joinRes) && joinRes.value === "rejected-foreign-join").toBe(true)
      expect(handedOffCalled).toBe(false)

      yield* Deferred.succeed(releaseRun, undefined)
      expect(yield* Fiber.join(runFiber).pipe(Effect.timeout("2 seconds"))).toBe("repl-run")
      yield* Scope.close(scope, Exit.void)
      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("Runner.cancelMatching shellOnly converges cleanly under a waiting-graph cycle without spinning", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }

      const runnerA = Runner.make<string>(scope, { acquireLease: acquire, onInterrupt: Effect.succeed("a-int") })
      const runnerB = Runner.make<string>(scope, { acquireLease: acquire, onInterrupt: Effect.succeed("b-int") })

      const aEntered = yield* Deferred.make<void>()
      const bWaitingOnA = yield* Deferred.make<void>()
      const bQueued = yield* Deferred.make<void>()
      const releaseA = yield* Deferred.make<void>()
      const bOwner: DrainGuard.DrainOwner = { ownerSessionID: "match-shell" }

      let observedPass1: Runner.CancelResult | undefined
      let observedPass2: Runner.CancelResult | undefined
      // Runner A holds an uninterruptible run that invokes runnerB.cancelMatching twice (forming cycle A -> B -> A)
      const aFiber = yield* runnerA
        .ensureRunning(
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Deferred.succeed(aEntered, undefined)
              yield* Deferred.await(bQueued)
              observedPass1 = yield* runnerB.cancelMatching((m) => m.creatorSessionID === "match-shell")
              observedPass2 = yield* runnerB.cancelMatching((m) => m.creatorSessionID === "match-shell")
              yield* Deferred.await(releaseA)
              return "a-done"
            }),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(aEntered).pipe(Effect.timeout("2 seconds"))

      // Runner B runs a matching shell that blocks uninterruptibly on runnerA.cancelDetailed (edge B -> A),
      // while a non-matching pending run sits behind it (ShellThenRun -> shellOnly)
      const bShell = yield* runnerB
        .startShell(
          Effect.uninterruptible(
            Deferred.succeed(bWaitingOnA, undefined).pipe(Effect.andThen(runnerA.cancelDetailed), Effect.as("b-shell")),
          ),
        )
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, bOwner), Effect.forkChild)
      yield* Deferred.await(bWaitingOnA).pipe(Effect.timeout("2 seconds"))

      const bPending = yield* runnerB.ensureRunning(Effect.succeed("b-promoted")).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(runnerB.state._tag).toBe("ShellThenRun")
      yield* Deferred.succeed(bQueued, undefined)

      yield* Deferred.succeed(releaseA, undefined)
      expect(yield* Fiber.join(aFiber).pipe(Effect.timeout("2 seconds"))).toBe("a-int")
      expect(observedPass1).toEqual({ tag: "ShellThenRun", progressed: true })
      expect(observedPass2).toEqual({ tag: "Idle", progressed: false })
      expect(yield* Fiber.join(bPending).pipe(Effect.timeout("2 seconds"))).toBe("b-promoted")
      yield* Fiber.await(bShell).pipe(Effect.timeout("2 seconds"))
      yield* Scope.close(scope, Exit.void)
      expect(active).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("Permission.reply reject and always cascades claim all entries before first publish and settle all deferreds on primary listener defect", () =>
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      const events = yield* EventV2Bridge.Service
      const sessions = yield* Session.Service

      for (const mode of ["reject", "always"] as const) {
        const sess = yield* sessions.create({ title: `perm-cascade-defect-${mode}` })
        const bothAsked = yield* Deferred.make<void>()
        let askedCount = 0

        const offAsk = yield* events.listen((ev) =>
          Effect.sync(() => {
            if (ev.type !== Permission.Event.Asked.type) return
            const data = ev.data as { readonly sessionID?: string }
            if (data.sessionID !== sess.id) return
            askedCount += 1
            if (askedCount === 2) Deferred.doneUnsafe(bothAsked, Exit.void)
          }),
        )
        const offReply = yield* events.listen((ev) =>
          Effect.suspend(() => {
            if (ev.type !== Permission.Event.Replied.type) return Effect.void
            const data = ev.data as { readonly sessionID?: string }
            if (data.sessionID !== sess.id) return Effect.void
            return Effect.die(new Error(`primary-listener-defect-${mode}`))
          }),
        )

        yield* Effect.gen(function* () {
          const p1 = yield* permission
            .ask({
              sessionID: sess.id,
              permission: "bash",
              patterns: ["echo one"],
              metadata: {},
              always: ["echo *"],
              ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
            })
            .pipe(Effect.exit, Effect.forkChild)
          const p2 = yield* permission
            .ask({
              sessionID: sess.id,
              permission: "bash",
              patterns: ["echo two"],
              metadata: {},
              always: ["echo *"],
              ruleset: [{ permission: "bash", pattern: "*", action: "ask" }],
            })
            .pipe(Effect.exit, Effect.forkChild)

          yield* Deferred.await(bothAsked).pipe(Effect.timeout("2 seconds"))
          const pending = (yield* permission.list()).filter((r) => r.sessionID === sess.id)
          expect(pending).toHaveLength(2)

          const replyExit = yield* permission.reply({ requestID: pending[0]!.id, reply: mode }).pipe(Effect.exit)
          expect(Exit.isFailure(replyExit)).toBe(true)

          // BOTH primary and cascaded ask deferreds MUST settle without hanging!
          const e1 = yield* Fiber.join(p1).pipe(Effect.timeout("2 seconds"))
          const e2 = yield* Fiber.join(p2).pipe(Effect.timeout("2 seconds"))
          if (mode === "reject") {
            expect(Exit.isFailure(e1)).toBe(true)
            expect(Exit.isFailure(e2)).toBe(true)
          }
          if (mode === "always") {
            expect(Exit.isSuccess(e1)).toBe(true)
            expect(Exit.isSuccess(e2)).toBe(true)
          }
          // Pending list MUST be completely empty (cascaded entry was claimed synchronously before primary publish)
          const remaining = (yield* permission.list()).filter((r) => r.sessionID === sess.id)
          expect(remaining).toHaveLength(0)
        }).pipe(Effect.ensuring(offReply.pipe(Effect.andThen(offAsk))))
      }
    }),
  )

  it.live("Runner.drainLive propagates disposal as an infrastructure defect rather than silent onInterrupt when suspended in onBusy", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const acquire = (): Runner.AcquireLeaseResult => {
        active += 1
        return {
          release: () => {
            active -= 1
          },
        }
      }
      const onBusyEntered = yield* Deferred.make<void>()
      const releaseOnBusy = yield* Deferred.make<void>()
      let idleCalled = false
      let workRan = false
      let onInterruptCalled = false

      const runner = Runner.make<string>(scope, {
        acquireLease: acquire,
        onInterrupt: Effect.sync(() => {
          onInterruptCalled = true
          return "silent-fallback"
        }),
      })

      const runFiber = yield* runner
        .ensureRunning(
          Effect.sync(() => {
            workRan = true
            return "ok"
          }),
          {
            onBusy: Deferred.succeed(onBusyEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseOnBusy))),
            onIdle: Effect.sync(() => {
              idleCalled = true
            }),
          },
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(onBusyEntered).pipe(Effect.timeout("2 seconds"))

      // Dispose runner via drainLive while acquiring lifetime is suspended inside onBusy
      const drainFiber = yield* runner.drainLive.pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseOnBusy, undefined)

      const runExit = yield* Fiber.join(runFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(drainFiber).pipe(Effect.timeout("2 seconds"))

      expect(Exit.isFailure(runExit)).toBe(true)
      expect(onInterruptCalled).toBe(false)
      expect(workRan).toBe(false)
      expect(idleCalled).toBe(true)
      expect(active).toBe(0)
      yield* Scope.close(scope, Exit.void)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("S2 background job self-cancelling inside beginPersistence deferred listener completes delayed descendant cancel before interrupting", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "s2-self-cancel-root" })
      const child = yield* sessions.create({ title: "s2-self-cancel-child", parentID: root.id })

      const childStarted = yield* Deferred.make<void>()
      const childCleanupDone = yield* Deferred.make<void>()
      const scanDone = yield* Deferred.make<void>()
      let scanCompletedAllDescendants = false
      let postPersistRan = false

      const childFiber = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Effect.acquireUseRelease(
            Deferred.succeed(childStarted, undefined),
            () => Effect.never,
            () =>
              Effect.sleep("25 millis").pipe(
                Effect.andThen(Deferred.succeed(childCleanupDone, undefined)),
              ),
          ).pipe(Effect.as(fallbackResult)),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(childStarted).pipe(Effect.timeout("2 seconds"))

      const off = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== TestDurablePersistEvent.type) return
          const data = ev.data as { readonly id?: string }
          if (data.id !== root.id) return
          yield* runState.cancel(root.id)
          scanCompletedAllDescendants = true
          yield* Deferred.succeed(scanDone, undefined)
        }),
      )

      yield* Effect.gen(function* () {
        const job = yield* jobs.start({
          id: root.id,
          type: "agent",
          metadata: { sessionId: root.id },
          run: runState
            .withPromptAdmission(
              root.id,
              MessageID.ascending(),
              Effect.gen(function* () {
                yield* runState.beginPersistence(root.id, () =>
                  events.publish(TestDurablePersistEvent, { id: root.id, value: "s2-self-cancel" }),
                )
                postPersistRan = true
                return "should-not-complete"
              }),
            )
            .pipe(Effect.as("done")),
        })

        const waited = yield* jobs.wait({ id: job.id, timeout: 2_000 })
        expect(waited.timedOut).toBe(false)
        yield* Deferred.await(scanDone).pipe(Effect.timeout("2 seconds"))
        yield* Deferred.await(childCleanupDone).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))
        yield* Effect.sleep("10 millis")
        expect(scanCompletedAllDescendants).toBe(true)
        expect(postPersistRan).toBe(false)
        expect(yield* activity.activeCount(root.id)).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("cross-runtime Permission always approval does not override explicit deny in another runtime ruleset", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const permA = yield* Permission.Service
      const db = yield* Database.Service
      const events = yield* EventV2Bridge.Service
      const ctx = yield* InstanceRef
      const sess = yield* sessions.create({ title: "perm-deny-precedence" })

      const secondLayer = Layer.fresh(
        LayerNode.compile(Permission.node, [
          [Database.node, Layer.succeed(Database.Service, db)],
          [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
        ]),
      )
      const secondScope = yield* Scope.make("parallel")
      const secondCtx = yield* Layer.buildWithScope(secondLayer, secondScope)
      const permB = Context.get(secondCtx, Permission.Service)
      expect(permB).not.toBe(permA)

      yield* Effect.gen(function* () {
        // Runtime A grants "always" for edit:*
        const askedA = yield* Deferred.make<void>()
        const offAsked = yield* events.listen((ev) =>
          Effect.sync(() => {
            if (ev.type === Permission.Event.Asked.type) Deferred.doneUnsafe(askedA, Exit.void)
          }),
        )
        const askA = yield* permA
          .ask({
            sessionID: sess.id,
            permission: "edit",
            patterns: ["foo.ts"],
            metadata: {},
            always: ["*"],
            ruleset: [{ permission: "edit", pattern: "*", action: "ask" }],
          })
          .pipe(Effect.forkChild)
        yield* Deferred.await(askedA).pipe(Effect.timeout("2 seconds"))
        const pendingA = (yield* permA.list()).filter((r) => r.sessionID === sess.id)
        expect(pendingA).toHaveLength(1)
        yield* permA.reply({ requestID: pendingA[0]!.id, reply: "always" })
        yield* Fiber.join(askA).pipe(Effect.timeout("2 seconds"))
        yield* offAsked

        // Runtime B has an explicit DENY for edit:secret.ts -> cross-runtime approval from A MUST NOT override it!
        const denyExit = yield* permB
          .ask({
            sessionID: sess.id,
            permission: "edit",
            patterns: ["secret.ts"],
            metadata: {},
            always: [],
            ruleset: [{ permission: "edit", pattern: "secret.ts", action: "deny" }],
          })
          .pipe(Effect.provideService(InstanceRef, ctx), Effect.exit)
        expect(Exit.isFailure(denyExit)).toBe(true)

        // Runtime B with an "ask" ruleset STILL honors the cross-runtime approval from A
        const allowExit = yield* permB
          .ask({
            sessionID: sess.id,
            permission: "edit",
            patterns: ["normal.ts"],
            metadata: {},
            always: [],
            ruleset: [{ permission: "edit", pattern: "*", action: "ask" }],
          })
          .pipe(Effect.provideService(InstanceRef, ctx), Effect.exit)
        expect(Exit.isSuccess(allowExit)).toBe(true)
      }).pipe(Effect.ensuring(Scope.close(secondScope, Exit.void)))
    }),
  )

  it.live("Runner reports infrastructure error on shell scope disposal without resolving through onInterrupt", () =>
    Effect.gen(function* () {
      const workScope = yield* Scope.make("parallel")
      const events: string[] = []
      const entered = yield* Deferred.make<void>()
      const runner = Runner.make<string>(workScope, {
        onInterrupt: Effect.sync(() => {
          events.push("onInterrupt")
          return "silent-cancel"
        }),
        onError: () =>
          Effect.sync(() => {
            events.push("onError")
          }),
        onIdle: Effect.sync(() => {
          events.push("onIdle")
        }),
        acquireLease: () => ({
          release: () => {
            events.push("release")
          },
        }),
      })

      const shellFiber = yield* runner
        .startShell(
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            return yield* Effect.never.pipe(Effect.as("never"))
          }),
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"))

      // Mirror instance disposal: close workScope BEFORE drainLive (no explicit cancel)
      yield* Scope.close(workScope, Exit.void)
      yield* runner.drainLive

      const exit = yield* Fiber.join(shellFiber).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(events).not.toContain("onInterrupt")
      const errIdx = events.indexOf("onError")
      const idleIdx = events.indexOf("onIdle")
      const relIdx = events.indexOf("release")
      expect(errIdx).toBeGreaterThanOrEqual(0)
      expect(idleIdx).toBeGreaterThan(errIdx)
      expect(relIdx).toBeGreaterThan(idleIdx)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("Runner reports infrastructure error when disposal drops a required async shouldReArm continuation", () =>
    Effect.gen(function* () {
      const workScope = yield* Scope.make("parallel")
      const events: string[] = []
      const rearmEntered = yield* Deferred.make<void>()
      const rearmGate = yield* Deferred.make<boolean>()
      let runs = 0

      const runner = Runner.make<string>(workScope, {
        shouldReArm: Effect.gen(function* () {
          yield* Deferred.succeed(rearmEntered, undefined)
          return yield* Deferred.await(rearmGate)
        }),
        onError: () =>
          Effect.sync(() => {
            events.push("onError")
          }),
        onIdle: Effect.sync(() => {
          events.push("onIdle")
        }),
        acquireLease: () => ({
          release: () => {
            events.push("release")
          },
        }),
      })

      const runFiber = yield* runner
        .ensureRunning(
          Effect.sync(() => {
            runs += 1
            return "first-turn-ok"
          }),
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(rearmEntered).pipe(Effect.timeout("2 seconds"))

      // Dispose concurrently while shouldReArm is suspended, then let shouldReArm demand continuation
      const drainFiber = yield* runner.drainLive.pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(rearmGate, true)

      yield* Fiber.join(drainFiber).pipe(Effect.timeout("2 seconds"))
      const exit = yield* Fiber.join(runFiber).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(runs).toBe(1)
      const errIdx = events.indexOf("onError")
      const idleIdx = events.indexOf("onIdle")
      const relIdx = events.indexOf("release")
      expect(errIdx).toBeGreaterThanOrEqual(0)
      expect(idleIdx).toBeGreaterThan(errIdx)
      expect(relIdx).toBeGreaterThan(idleIdx)
      yield* Scope.close(workScope, Exit.void)
    }),
  )

  it.instance("runner-less SessionRunState.cancel does not clobber concurrent replacement runner status", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "runnerless-cancel-replacement" })
      const child = yield* sessions.create({ parentID: root.id, title: "runnerless-cancel-child" })

      const delStarted = yield* Deferred.make<void>()
      const childStarted = yield* Deferred.make<void>()
      const replEntered = yield* Deferred.make<void>()
      const replRelease = yield* Deferred.make<void>()
      const statusLog: Array<string> = []
      let replFiberRef: Fiber.Fiber<Exit.Exit<SessionV1.WithParts, unknown>, never> | undefined

      const off = yield* events.listen((ev) =>
        Effect.sync(() => {
          if (ev.type === SessionStatus.Event.Status.type) {
            const d = ev.data as { sessionID: string; status: { type: string } }
            if (d.sessionID === root.id) statusLog.push(d.status.type)
          }
        }),
      )

      yield* Effect.gen(function* () {
        // Hold a root S3 delivery AND a child runner, with ZERO root runners
        const delFiber = yield* runState
          .trackDelivery(
            root.id,
            Effect.gen(function* () {
              yield* Deferred.succeed(delStarted, undefined)
              return yield* Effect.never
            }),
          )
          .pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(delStarted).pipe(Effect.timeout("2 seconds"))

        // When stopTree interrupts the child, spawn an independent (detached) replacement runner on root
        const childFiber = yield* runState
          .withPromptAdmission(
            child.id,
            MessageID.ascending(),
            runState.ensureRunning(
              child.id,
              Effect.succeed(fallbackResult),
              Effect.gen(function* () {
                yield* Deferred.succeed(childStarted, undefined)
                return yield* Effect.never.pipe(
                  Effect.onInterrupt(() =>
                    DrainGuard.withDetachedOwner(
                      undefined,
                      runState
                        .withPromptAdmission(
                          root.id,
                          MessageID.ascending(),
                          runState.ensureRunning(
                            root.id,
                            Effect.succeed(fallbackResult),
                            Effect.gen(function* () {
                              yield* Deferred.succeed(replEntered, undefined)
                              yield* Deferred.await(replRelease)
                              return fallbackResult
                            }),
                          ),
                        )
                        .pipe(Effect.exit, Effect.forkDetach),
                    ).pipe(
                      Effect.tap((f) =>
                        Effect.sync(() => {
                          replFiberRef = f
                        }),
                      ),
                      Effect.asVoid,
                      Effect.ignore,
                    ),
                  ),
                )
              }).pipe(Effect.as(fallbackResult)),
            ),
          )
          .pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(childStarted).pipe(Effect.timeout("2 seconds"))

        const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
        yield* Deferred.await(replEntered).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.await(delFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))

        // Replacement is still actively running — its local status MUST remain busy (not clobbered to idle)
        expect((yield* status.get(root.id)).type).toBe("busy")
        const busyIdx = statusLog.lastIndexOf("busy")
        expect(busyIdx).toBeGreaterThanOrEqual(0)
        expect(statusLog.slice(busyIdx + 1)).toEqual([])

        yield* Deferred.succeed(replRelease, undefined)
        expect(replFiberRef).toBeDefined()
        const replExit = yield* Fiber.join(replFiberRef!).pipe(Effect.timeout("2 seconds"))
        expect(Exit.isSuccess(replExit)).toBe(true)
        yield* Effect.sleep("10 millis")
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(off))
    }),
  )

  it.instance("dormant Idle runner with active root delivery and non-idle status emits Status(idle) before active: 0 on cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "dormant-runner-delivery-order" })

      // 1. Run and finish one prompt so a dormant Idle runner remains in activeRunnersBySession
      yield* runState.withPromptAdmission(
        root.id,
        MessageID.ascending(),
        runState.ensureRunning(root.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult)),
      )
      yield* Effect.sleep("10 millis")
      expect(yield* activity.activeCount(root.id)).toBe(0)

      // 2. Establish non-idle status + active root S3 delivery while the runner is dormant Idle
      yield* status.set(root.id, { type: "busy" })
      const delStarted = yield* Deferred.make<void>()
      const delFiber = yield* runState
        .trackDelivery(
          root.id,
          Effect.gen(function* () {
            yield* Deferred.succeed(delStarted, undefined)
            return yield* Effect.never
          }),
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(delStarted).pipe(Effect.timeout("2 seconds"))
      expect(yield* activity.activeCount(root.id)).toBe(1)

      const order: string[] = []
      const off = events.onPublishedSync((ev) => {
        if (ev.type === SessionStatus.Event.Status.type) {
          const d = ev.data as { sessionID: string; status: { type: string } }
          if (d.sessionID === root.id) order.push(`status:${d.status.type}`)
        }
        if (ev.type === SessionTreeActivityEvent.Activity.type) {
          const d = ev.data as { rootID: string; active: number }
          if (d.rootID === root.id) order.push(`active:${d.active}`)
        }
      })

      yield* Effect.gen(function* () {
        yield* runState.cancel(root.id)
        yield* Fiber.await(delFiber).pipe(Effect.timeout("2 seconds"))
        const idleIdx = order.indexOf("status:idle")
        const zeroIdx = order.indexOf("active:0")
        expect(idleIdx).toBeGreaterThanOrEqual(0)
        expect(zeroIdx).toBeGreaterThan(idleIdx)
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.instance("BackgroundJob.start registers provisional token before commitLease publish so reentrant cancel catches the starting job", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const ctx = yield* InstanceRef
      const root = yield* sessions.create({ title: "provisional-token-reentrant-cancel" })

      const cancelDone = yield* Deferred.make<Exit.Exit<unknown, unknown>>()
      let triggered = false
      const off = events.onPublishedSync((ev) => {
        if (triggered || ev.type !== SessionTreeActivityEvent.Activity.type) return
        const d = ev.data as { rootID: string; active: number }
        if (d.rootID === root.id && d.active === 1) {
          triggered = true
          // Synchronously during commitLease publication, take snapshotTokens + cancel root
          Effect.runFork(
            runState.cancel(root.id).pipe(
              Effect.provideService(InstanceRef, ctx),
              Effect.exit,
              Effect.tap((exit) => Deferred.succeed(cancelDone, exit)),
              Effect.asVoid,
            ),
          )
        }
      })

      yield* Effect.gen(function* () {
        const job = yield* jobs.start({
          type: "bash",
          metadata: { sessionId: root.id },
          run: Effect.never.pipe(Effect.as("never")),
        })
        const cancelExit = yield* Deferred.await(cancelDone).pipe(Effect.timeout("2 seconds"))
        expect(Exit.isSuccess(cancelExit)).toBe(true)
        const waited = yield* jobs.wait({ id: job.id, timeout: 2_000 })
        expect(waited.timedOut).toBe(false)
        expect(waited.info?.status).toBe("cancelled")
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.live("Runner post-spawn shell disposal does not complete shell.cancelled or resolve through onInterrupt", () =>
    Effect.gen(function* () {
      const workScope = yield* Scope.make("parallel")
      const events: string[] = []
      const onBusyEntered = yield* Deferred.make<void>()
      const onBusyRelease = yield* Deferred.make<void>()

      const runner = Runner.make<string>(workScope, {
        onBusy: Effect.gen(function* () {
          yield* Deferred.succeed(onBusyEntered, undefined)
          yield* Deferred.await(onBusyRelease)
        }),
        onInterrupt: Effect.sync(() => {
          events.push("onInterrupt")
          return "silent-cancel"
        }),
        onError: () =>
          Effect.sync(() => {
            events.push("onError")
          }),
        onIdle: Effect.sync(() => {
          events.push("onIdle")
        }),
        acquireLease: () => ({
          release: () => {
            events.push("release")
          },
        }),
      })

      const shellFiber = yield* runner.startShell(Effect.never.pipe(Effect.as("never"))).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(onBusyEntered).pipe(Effect.timeout("2 seconds"))
      const drainFiber = yield* runner.drainLive.pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(onBusyRelease, undefined)

      yield* Fiber.join(drainFiber).pipe(Effect.timeout("2 seconds"))
      const exit = yield* Fiber.join(shellFiber).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(events).not.toContain("onInterrupt")
      yield* Scope.close(workScope, Exit.void)
    }),
  )

  it.instance("independent replacement delivery failing during an unrelated root cancel scan still publishes infrastructure error", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "repl-delivery-infra-error" })
      const child = yield* sessions.create({ parentID: root.id, title: "repl-delivery-child" })

      const childStarted = yield* Deferred.make<void>()
      const childCancelling = yield* Deferred.make<void>()
      const releaseChild = yield* Deferred.make<void>()
      const errors: string[] = []

      const off = events.onPublishedSync((ev) => {
        if (ev.type === SessionV1.Event.Error.type) {
          const d = ev.data as { sessionID?: string; error?: { data?: { message?: string } } }
          if (d.sessionID === root.id) errors.push(d.error?.data?.message ?? "error")
        }
      })

      yield* Effect.gen(function* () {
        const childFiber = yield* runState
          .ensureRunning(
            child.id,
            Effect.succeed(fallbackResult),
            Deferred.succeed(childStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(childCancelling, undefined).pipe(Effect.andThen(Deferred.await(releaseChild))),
              ),
              Effect.as(fallbackResult),
            ),
          )
          .pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(childStarted).pipe(Effect.timeout("2 seconds"))

        const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
        yield* Deferred.await(childCancelling).pipe(Effect.timeout("2 seconds"))

        // Independent replacement delivery admitted on root while root cancel scan is active fails with defect
        yield* runState.trackDelivery(root.id, Effect.die(new Error("replacement delivery boom")))
        yield* Effect.sleep("25 millis")
        expect(errors.length).toBeGreaterThanOrEqual(1)

        yield* Deferred.succeed(releaseChild, undefined)
        yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.live("synchronously throwing Runner onError and onReArmError callbacks do not wedge runner or hang callers", () =>
    Effect.gen(function* () {
      const workScope = yield* Scope.make("parallel")
      let idleCount = 0
      let releaseCount = 0
      const runner = Runner.make<string>(workScope, {
        shouldReArm: Effect.die(new Error("rearm check failed")),
        onReArmError: () => {
          throw new Error("sync throw in onReArmError")
        },
        onError: () => {
          throw new Error("sync throw in onError")
        },
        onIdle: Effect.sync(() => {
          idleCount += 1
        }),
        acquireLease: () => ({
          release: () => {
            releaseCount += 1
          },
        }),
      })

      const exit1 = yield* runner.ensureRunning(Effect.succeed("ok")).pipe(Effect.exit, Effect.timeout("2 seconds"))
      expect(Exit.isSuccess(exit1)).toBe(true)
      expect(runner.state._tag).toBe("Idle")
      expect(idleCount).toBe(1)

      const exit2 = yield* runner.ensureRunning(Effect.die(new Error("work defect"))).pipe(Effect.exit, Effect.timeout("2 seconds"))
      expect(Exit.isFailure(exit2)).toBe(true)
      expect(runner.state._tag).toBe("Idle")
      expect(idleCount).toBe(2)
      yield* Effect.sleep("10 millis")
      expect(releaseCount).toBe(2)
      yield* Scope.close(workScope, Exit.void)
    }),
  )

  it.instance("runner-less SessionRunState.cancel preserves independent replacement delivery admitted during idle publication", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const ctx = yield* InstanceRef
      const root = yield* sessions.create({ title: "runnerless-cancel-repl-delivery" })

      const origDelStarted = yield* Deferred.make<void>()
      const replDelStarted = yield* Deferred.make<void>()
      const replDelRelease = yield* Deferred.make<void>()
      const replDelFinished = yield* Deferred.make<boolean>()
      let spawnedRepl = false

      const off = events.onPublishedSync((ev) => {
        if (spawnedRepl || ev.type !== SessionStatus.Event.Status.type) return
        const d = ev.data as { sessionID: string; status: { type: string } }
        if (d.sessionID === root.id && d.status.type === "idle") {
          spawnedRepl = true
          // Admit an independent (detached) replacement S3 delivery on root during runner-less idle publication
          Effect.runFork(
            DrainGuard.withDetachedOwner(
              undefined,
              runState.trackDelivery(
                root.id,
                Effect.gen(function* () {
                  yield* Deferred.succeed(replDelStarted, undefined)
                  yield* Deferred.await(replDelRelease)
                  yield* Deferred.succeed(replDelFinished, true)
                }),
              ),
            ).pipe(Effect.provideService(InstanceRef, ctx)),
          )
        }
      })

      yield* Effect.gen(function* () {
        const origDelFiber = yield* runState
          .trackDelivery(
            root.id,
            Effect.gen(function* () {
              yield* Deferred.succeed(origDelStarted, undefined)
              return yield* Effect.never
            }),
          )
          .pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(origDelStarted).pipe(Effect.timeout("2 seconds"))

        yield* runState.cancel(root.id)
        yield* Fiber.await(origDelFiber).pipe(Effect.timeout("2 seconds"))
        yield* Deferred.await(replDelStarted).pipe(Effect.timeout("2 seconds"))
        // Independent replacement delivery MUST remain active (not cancelled by initial rootPhase)
        expect(yield* activity.activeCount(root.id)).toBe(1)

        yield* Deferred.succeed(replDelRelease, undefined)
        expect(yield* Deferred.await(replDelFinished).pipe(Effect.timeout("2 seconds"))).toBe(true)
        yield* Effect.sleep("10 millis")
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.instance("runner self-cancel completes full descendant convergence scan even with delayed child cleanup spawning a late delivery", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "self-cancel-descendant-scan" })
      const child = yield* sessions.create({ parentID: root.id, title: "self-cancel-child" })

      const childStarted = yield* Deferred.make<void>()
      const lateJobStarted = yield* Deferred.make<void>()
      const lateJobCancelled = yield* Deferred.make<boolean>()
      let lateDeliveryRan = false
      let selfCancelReturned = false

      const childFiber = yield* runState
        .ensureRunning(
          child.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(childStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sleep("25 millis").pipe(
                Effect.andThen(
                  runState.trackDelivery(
                    root.id,
                    Effect.sync(() => {
                      lateDeliveryRan = true
                    }),
                  ),
                ),
                Effect.andThen(
                  jobs.start({
                    id: `job_self_cancel_late_${child.id}`,
                    type: "shell",
                    metadata: { sessionId: root.id },
                    run: Deferred.succeed(lateJobStarted, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() => Deferred.succeed(lateJobCancelled, true).pipe(Effect.asVoid)),
                      Effect.as("never"),
                    ),
                  }),
                ),
                Effect.andThen(Deferred.await(lateJobStarted)),
              ),
            ),
            Effect.as(fallbackResult),
          ),
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(childStarted).pipe(Effect.timeout("2 seconds"))

      // Running worker on root cancels its OWN tree; uninterruptible scan must finish cancelling late work
      const rootFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Effect.gen(function* () {
            yield* runState.cancel(root.id)
            selfCancelReturned = true
            return fallbackResult
          }),
        )
        .pipe(Effect.exit, Effect.forkChild)

      yield* Fiber.await(rootFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))
      // Worker is interrupted right after the uninterruptible cancel scan finishes draining child cleanup & late job
      expect(selfCancelReturned).toBe(false)
      expect(lateDeliveryRan).toBe(false)
      expect(yield* Deferred.isDone(lateJobStarted)).toBe(true)
      yield* Effect.sleep("20 millis")
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* Deferred.await(lateJobCancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)
      yield* Effect.sleep("10 millis")
      expect(yield* activity.activeCount(root.id)).toBe(0)
    }),
  )

  it.instance("external cancel of pre-handoff S1a admission inside S3 delivery emits zero false infrastructure errors", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "s3-s1a-cancel-no-false-infra" })

      const admEntered = yield* Deferred.make<void>()
      const errors: string[] = []
      const off = events.onPublishedSync((ev) => {
        if (ev.type === SessionV1.Event.Error.type) {
          const d = ev.data as { sessionID?: string; error?: { data?: { message?: string } } }
          if (d.sessionID === root.id) errors.push(d.error?.data?.message ?? "error")
        }
      })

      yield* Effect.gen(function* () {
        yield* runState.trackDelivery(
          root.id,
          runState.withPromptAdmission(
            root.id,
            MessageID.ascending(),
            Effect.gen(function* () {
              yield* Deferred.succeed(admEntered, undefined)
              return yield* Effect.never
            }),
          ),
        )
        yield* Deferred.await(admEntered).pipe(Effect.timeout("2 seconds"))
        yield* runState.cancel(root.id)
        yield* Effect.sleep("20 millis")
        expect(errors).toEqual([])
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.instance("self-cancellation inside first deferred listener stops second listener registered on the same event", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "same-event-two-listeners" })

      let listener1Ran = false
      let listener2Ran = false
      let postPersistRan = false

      const off1 = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (ev.type !== TestDurablePersistEvent.type) return
          const d = ev.data as { id: string; value: string }
          if (d.id === root.id && d.value === "same-event-cancel") {
            listener1Ran = true
            yield* runState.cancel(root.id)
          }
        }),
      )
      const off2 = yield* events.listen((ev) =>
        Effect.sync(() => {
          if (ev.type !== TestDurablePersistEvent.type) return
          const d = ev.data as { id: string; value: string }
          if (d.id === root.id && d.value === "same-event-cancel") {
            listener2Ran = true
          }
        }),
      )

      yield* Effect.gen(function* () {
        const exit = yield* runState
          .withPromptAdmission(
            root.id,
            MessageID.ascending(),
            Effect.gen(function* () {
              yield* runState.beginPersistence(root.id, () =>
                events.publish(TestDurablePersistEvent, { id: root.id, value: "same-event-cancel" }),
              )
              postPersistRan = true
              return "should-not-run"
            }),
          )
          .pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(listener1Ran).toBe(true)
        expect(listener2Ran).toBe(false)
        expect(postPersistRan).toBe(false)
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(off1.pipe(Effect.andThen(off2))))
    }),
  )

  it.instance("SessionRunState.cancel drains standalone pre-handoff S1a admission cleanup and cancels late delivery before returning", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "standalone-s1a-drain-finalizer" })

      const admEntered = yield* Deferred.make<void>()
      const lateJobStarted = yield* Deferred.make<void>()
      const lateJobCancelled = yield* Deferred.make<boolean>()
      let lateDeliveryRan = false

      const admFiber = yield* runState
        .withPromptAdmission(
          root.id,
          MessageID.ascending(),
          Deferred.succeed(admEntered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sleep("25 millis").pipe(
                Effect.andThen(
                  runState.trackDelivery(
                    root.id,
                    Effect.sync(() => {
                      lateDeliveryRan = true
                    }),
                  ),
                ),
                Effect.andThen(
                  jobs.start({
                    id: `job_standalone_s1a_late_${root.id}`,
                    type: "shell",
                    metadata: { sessionId: root.id },
                    run: Deferred.succeed(lateJobStarted, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() => Deferred.succeed(lateJobCancelled, true).pipe(Effect.asVoid)),
                      Effect.as("never"),
                    ),
                  }),
                ),
                Effect.andThen(Deferred.await(lateJobStarted)),
              ),
            ),
          ),
        )
        .pipe(Effect.exit, Effect.forkChild)

      yield* Deferred.await(admEntered).pipe(Effect.timeout("2 seconds"))
      yield* runState.cancel(root.id)
      // By the time cancel returns, delayed S1a cleanup finished, late delivery was rejected, and late job was drained!
      expect(lateDeliveryRan).toBe(false)
      expect(yield* Deferred.isDone(lateJobStarted)).toBe(true)
      expect(yield* Deferred.await(lateJobCancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)
      yield* Fiber.await(admFiber).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("10 millis")
      expect(yield* activity.activeCount(root.id)).toBe(0)
    }),
  )

  it.instance("SessionRunState.cancel preserves independent replacement S1a admission admitted during runner-less cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const ctx = yield* InstanceRef
      const root = yield* sessions.create({ title: "repl-s1a-admission-preserved" })

      const origAdmEntered = yield* Deferred.make<void>()
      const replAdmEntered = yield* Deferred.make<void>()
      const replAdmRelease = yield* Deferred.make<void>()
      const replAdmDone = yield* Deferred.make<Exit.Exit<string, unknown>>()
      let spawnedRepl = false

      const off = events.onPublishedSync((ev) => {
        if (spawnedRepl || ev.type !== SessionStatus.Event.Status.type) return
        const d = ev.data as { sessionID: string; status: { type: string } }
        if (d.sessionID === root.id && d.status.type === "idle") {
          spawnedRepl = true
          Effect.runFork(
            DrainGuard.withDetachedOwner(
              undefined,
              runState
                .withPromptAdmission(
                  root.id,
                  MessageID.ascending(),
                  Effect.gen(function* () {
                    yield* Deferred.succeed(replAdmEntered, undefined)
                    yield* Deferred.await(replAdmRelease)
                    return "repl-adm-ok"
                  }),
                )
                .pipe(
                  Effect.provideService(InstanceRef, ctx),
                  Effect.exit,
                  Effect.tap((exit) => Deferred.succeed(replAdmDone, exit)),
                  Effect.asVoid,
                ),
            ),
          )
        }
      })

      yield* Effect.gen(function* () {
        const origFiber = yield* runState
          .withPromptAdmission(
            root.id,
            MessageID.ascending(),
            Deferred.succeed(origAdmEntered, undefined).pipe(Effect.andThen(Effect.never)),
          )
          .pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(origAdmEntered).pipe(Effect.timeout("2 seconds"))

        yield* runState.cancel(root.id)
        yield* Fiber.await(origFiber).pipe(Effect.timeout("2 seconds"))
        yield* Deferred.await(replAdmEntered).pipe(Effect.timeout("2 seconds"))
        expect(yield* activity.activeCount(root.id)).toBe(1)

        yield* Deferred.succeed(replAdmRelease, undefined)
        const replExit = yield* Deferred.await(replAdmDone).pipe(Effect.timeout("2 seconds"))
        expect(Exit.isSuccess(replExit)).toBe(true)
        if (Exit.isSuccess(replExit)) expect(replExit.value).toBe("repl-adm-ok")
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.live("independent ensureRunning and joinIfBusy wait for hook-cancelled Running slot retirement with zero valley", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      let active = 0
      const activeHistory: number[] = []
      const recordActive = () => {
        activeHistory.push(active)
      }
      const acquireLease = (): Runner.Lease => {
        active += 1
        recordActive()
        let released = false
        return {
          release: () => {
            if (released) return
            released = true
            active -= 1
            recordActive()
          },
        }
      }

      const work1Entered = yield* Deferred.make<void>()
      const work1CleanupEntered = yield* Deferred.make<void>()
      const releaseWork1Cleanup = yield* Deferred.make<void>()
      let work2Runs = 0

      const runner = Runner.make<string>(scope, {
        onInterrupt: Effect.succeed("interrupted-fallback"),
      })

      const f1 = yield* runner
        .ensureRunning(
          Effect.acquireUseRelease(
            Deferred.succeed(work1Entered, undefined),
            () => Effect.never,
            () =>
              Deferred.succeed(work1CleanupEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseWork1Cleanup)),
              ),
          ).pipe(Effect.as("work1-done")),
          { acquireLease },
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(work1Entered).pipe(Effect.timeout("2 seconds"))

      // Cancel inside InRunnerHook so the slot stays Running with explicitCancel=true while work1 retires
      const hookRes = yield* DrainGuard.withRunnerHook(runner.cancelMatching(() => true))
      expect(hookRes).toEqual({ tag: "Running", progressed: true })
      yield* Deferred.await(work1CleanupEntered).pipe(Effect.timeout("2 seconds"))
      expect(runner.state._tag).toBe("Running")

      // Independent joinIfBusy and ensureRunning arrive while work1 is still retiring
      const joinFiber = yield* runner.joinIfBusy({ onInterrupt: Effect.succeed("bad-join-interrupt") }).pipe(Effect.forkChild)
      const f2 = yield* runner
        .ensureRunning(
          Effect.sync(() => {
            work2Runs += 1
            return "work2-ok"
          }),
          { acquireLease, onInterrupt: Effect.succeed("bad-ensure-interrupt") },
        )
        .pipe(Effect.forkChild)

      yield* Effect.sleep("20 millis")
      expect(work2Runs).toBe(0)
      activeHistory.length = 0

      yield* Deferred.succeed(releaseWork1Cleanup, undefined)

      expect(yield* Fiber.join(f1).pipe(Effect.timeout("2 seconds"))).toBe("interrupted-fallback")
      expect(yield* Fiber.join(joinFiber).pipe(Effect.timeout("2 seconds"))).toEqual(Option.none())
      expect(yield* Fiber.join(f2).pipe(Effect.timeout("2 seconds"))).toBe("work2-ok")
      expect(work2Runs).toBe(1)

      yield* Scope.close(scope, Exit.void)
      expect(active).toBe(0)
      // During the transition from retiring run1 to run2, credit must never dip to 0 before run2 acquires
      const zeroIdx = activeHistory.indexOf(0)
      expect(zeroIdx).toBe(activeHistory.length - 1)
    }),
  )

  it.instance("initial root SessionRunState.cancel preserves independent replacement started on dormant runner B during runner A cleanup", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const ctxA = yield* InstanceRef
      if (ctxA === undefined) throw new Error("expected InstanceRef")
      const root = yield* sessions.create({ title: "dormant-runner-b-preserved" })

      const ctxB = {
        ...ctxA,
        directory: `${ctxA.directory}/dormant-b-dir`,
      }

      // Prime dormant runner B on the same sessionID in a second directory, then let it return to Idle
      const warmB = yield* runState
        .ensureRunning(root.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult))
        .pipe(Effect.provideService(InstanceRef, ctxB))
      expect(warmB).toBe(fallbackResult)

      const interruptedBResult = { ...fallbackResult }
      const replBResult = { ...fallbackResult }
      const runAEntered = yield* Deferred.make<void>()
      const replBEntered = yield* Deferred.make<void>()
      const replBRelease = yield* Deferred.make<void>()
      const replBDone = yield* Deferred.make<Exit.Exit<SessionV1.WithParts, unknown>>()
      let replBWorkRan = false
      let spawnedReplB = false

      const off = events.onPublishedSync((ev) => {
        if (spawnedReplB || ev.type !== SessionStatus.Event.Status.type) return
        const d = ev.data as { sessionID: string; status: { type: string } }
        if (d.sessionID === root.id && d.status.type === "idle") {
          spawnedReplB = true
          Effect.runFork(
            DrainGuard.withDetachedOwner(
              undefined,
              runState
                .ensureRunning(
                  root.id,
                  Effect.succeed(interruptedBResult),
                  Effect.gen(function* () {
                    replBWorkRan = true
                    yield* Deferred.succeed(replBEntered, undefined)
                    yield* Deferred.await(replBRelease)
                    return replBResult
                  }),
                )
                .pipe(
                  Effect.provideService(InstanceRef, ctxB),
                  Effect.exit,
                  Effect.tap((exit) => Deferred.succeed(replBDone, exit)),
                  Effect.asVoid,
                ),
            ),
          )
        }
      })

      yield* Effect.gen(function* () {
        const fiberA = yield* runState
          .ensureRunning(
            root.id,
            Effect.succeed(fallbackResult),
            Deferred.succeed(runAEntered, undefined).pipe(Effect.andThen(Effect.never)),
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(runAEntered).pipe(Effect.timeout("2 seconds"))

        yield* runState.cancel(root.id)
        yield* Fiber.await(fiberA).pipe(Effect.timeout("2 seconds"))
        yield* Deferred.await(replBEntered).pipe(Effect.timeout("2 seconds"))
        expect(replBWorkRan).toBe(true)
        expect(yield* activity.activeCount(root.id)).toBe(1)

        yield* Deferred.succeed(replBRelease, undefined)
        const replExit = yield* Deferred.await(replBDone).pipe(Effect.timeout("2 seconds"))
        expect(Exit.isSuccess(replExit)).toBe(true)
        if (Exit.isSuccess(replExit)) expect(replExit.value).toBe(replBResult)
        yield* Effect.sleep("10 millis")
        expect(yield* activity.activeCount(root.id)).toBe(0)
      }).pipe(Effect.ensuring(Effect.sync(off)))
    }),
  )

  it.instance("failing live idle listener during runner-less SessionRunState.cancel still drains S3 deliveries before propagating failure", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "idle-listener-defect-cancel-delivery" })

      const deliveryStarted = yield* Deferred.make<void>()
      const deliveryCancelled = yield* Deferred.make<boolean>()
      const infraErrors: string[] = []
      const offErr = events.onPublishedSync((ev) => {
        if (ev.type !== SessionV1.Event.Error.type) return
        const data = ev.data as { sessionID?: string; error?: { data?: { ref?: string } } }
        const ref = data.error?.data?.ref
        if (data.sessionID === root.id && ref === Runner.RUNNER_INFRASTRUCTURE_ERROR_REF) {
          infraErrors.push(ref)
        }
      })
      const offIdleBoom = yield* events.listen((ev) => {
        if (ev.type !== SessionStatus.Event.Status.type) return Effect.void
        const data = ev.data as { sessionID?: string; status?: { type?: string } }
        if (data.sessionID === root.id && data.status?.type === "idle") {
          return Effect.die(new Error("boom-idle-listener"))
        }
        return Effect.void
      })

      yield* Effect.gen(function* () {
        yield* runState.trackDelivery(
          root.id,
          Deferred.succeed(deliveryStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(deliveryCancelled, true).pipe(Effect.asVoid)),
          ),
        )
        yield* Deferred.await(deliveryStarted).pipe(Effect.timeout("2 seconds"))
        expect(yield* activity.activeCount(root.id)).toBe(1)

        const cancelExit = yield* Effect.exit(runState.cancel(root.id))
        expect(Exit.isFailure(cancelExit)).toBe(true)
        expect(yield* Deferred.await(deliveryCancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)
        expect(yield* activity.activeCount(root.id)).toBe(0)
        expect(infraErrors).toEqual([])
      }).pipe(
        Effect.ensuring(offIdleBoom),
        Effect.ensuring(Effect.sync(offErr)),
      )
    }),
  )

  it.instance("deferred self-enclosing S2 close preserves cancel ownership and prevents resurrected same-session and child S3 deliveries", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "s2-deferred-self-close-root" })
      const child = yield* sessions.create({ title: "s2-deferred-self-close-child", parentID: root.id })

      const finalizerRan = yield* Deferred.make<void>()
      let sameSessionRunExecuted = false

      const job = yield* jobs.start({
        id: root.id,
        type: "agent",
        metadata: { sessionId: root.id },
        run: Effect.gen(function* () {
          // Self-cancel directly from inside the S2 job so Scope.close is deferred via onDeferredSelfClose
          yield* runState.cancel(root.id)
          return yield* Effect.never
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              // Attempt to resurrect same-session S3 delivery (both a runner wake AND a long-lived delivery)
              yield* runState.trackDelivery(
                root.id,
                runState
                  .ensureRunning(
                    root.id,
                    Effect.succeed(fallbackResult),
                    Effect.sync(() => {
                      sameSessionRunExecuted = true
                      return fallbackResult
                    }),
                  )
                  .pipe(Effect.andThen(Effect.never)),
              )
              // Also attempt a child-session S3 delivery (must be drained by follow-up scan)
              yield* runState.trackDelivery(child.id, Effect.never)
              yield* Deferred.succeed(finalizerRan, undefined)
            }),
          ),
          Effect.as("done"),
        ),
      })

      const waited = yield* jobs.wait({ id: job.id, timeout: 2_000 })
      expect(waited.timedOut).toBe(false)
      yield* Deferred.await(finalizerRan).pipe(Effect.timeout("2 seconds"))
      // Wait briefly for deferred physical close + provenance-filtered follow-up drain + ownership release
      yield* Effect.sleep("25 millis")
      expect(sameSessionRunExecuted).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      const diag = yield* runState.diagnostics()
      expect(diag).toEqual({ activeCancelScanCount: 0, activeCancelOwnerCount: 0, activeAdmissionCount: 0 })
    }),
  )

  it.instance("cancellation-derived uninterruptible delivery cleanup calling ensureRunning on runner-less root does not deadlock", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "cancel-derived-idle-root-no-deadlock" })

      const deliveryStarted = yield* Deferred.make<void>()
      let resurrectedWorkRan = false
      let cleanupReturnedFallback = false

      yield* runState.trackDelivery(
        root.id,
        Deferred.succeed(deliveryStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              const res = yield* runState.ensureRunning(
                root.id,
                Effect.succeed(fallbackResult),
                Effect.sync(() => {
                  resurrectedWorkRan = true
                  return fallbackResult
                }).pipe(Effect.andThen(Effect.never)),
              )
              if (res === fallbackResult) cleanupReturnedFallback = true
            }),
          ),
        ),
      )

      yield* Deferred.await(deliveryStarted).pipe(Effect.timeout("2 seconds"))
      yield* runState.cancel(root.id).pipe(Effect.timeout("2 seconds"))
      expect(cleanupReturnedFallback).toBe(true)
      expect(resurrectedWorkRan).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.instance("self-cancelling S3 delivery and S1b runner worker defer physical close and drain finalizer work before releasing ownership", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service

      // 1) S3 delivery cancels its own session then blocks on Effect.never; deferred close interrupts it and drains finalizer work
      const rootS3 = yield* sessions.create({ title: "self-cancel-s3-defer-root" })
      const childS3 = yield* sessions.create({ title: "self-cancel-s3-defer-child", parentID: rootS3.id })
      const s3FinalizerRan = yield* Deferred.make<void>()
      let s3ResurrectedRun = false

      yield* runState.trackDelivery(
        rootS3.id,
        Effect.gen(function* () {
          yield* runState.cancel(rootS3.id)
          return yield* Effect.never
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              yield* runState.trackDelivery(
                rootS3.id,
                runState
                  .ensureRunning(
                    rootS3.id,
                    Effect.succeed(fallbackResult),
                    Effect.sync(() => {
                      s3ResurrectedRun = true
                      return fallbackResult
                    }),
                  )
                  .pipe(Effect.andThen(Effect.never)),
              )
              yield* runState.trackDelivery(childS3.id, Effect.never)
              yield* Deferred.succeed(s3FinalizerRan, undefined)
            }),
          ),
        ),
      )

      yield* Deferred.await(s3FinalizerRan).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("25 millis")
      expect(s3ResurrectedRun).toBe(false)
      expect(yield* activity.activeCount(rootS3.id)).toBe(0)

      // 2) Running S1b worker cancels its own session; its interruption finalizer spawns a late same-session S3 delivery
      const rootS1b = yield* sessions.create({ title: "self-cancel-s1b-defer-root" })
      const s1bFinalizerRan = yield* Deferred.make<void>()
      let s1bResurrectedRun = false

      const workerFiber = yield* runState
        .ensureRunning(
          rootS1b.id,
          Effect.succeed(fallbackResult),
          Effect.gen(function* () {
            yield* runState.cancel(rootS1b.id)
            return yield* Effect.never
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                yield* runState.trackDelivery(
                  rootS1b.id,
                  runState
                    .ensureRunning(
                      rootS1b.id,
                      Effect.succeed(fallbackResult),
                      Effect.sync(() => {
                        s1bResurrectedRun = true
                        return fallbackResult
                      }),
                    )
                    .pipe(Effect.andThen(Effect.never)),
                )
                yield* Deferred.succeed(s1bFinalizerRan, undefined)
              }),
            ),
          ),
        )
        .pipe(Effect.exit, Effect.forkChild)

      yield* Fiber.await(workerFiber).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.await(s1bFinalizerRan).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("25 millis")
      expect(s1bResurrectedRun).toBe(false)
      expect(yield* activity.activeCount(rootS1b.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.instance("tree cancel drains superseded physically live S2 lifecycle even after replacement job reuses its ID", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "superseded-job-id-reuse-root" })
      const reusedId = `job_superseded_${root.id}`

      const oldJobStarted = yield* Deferred.make<void>()
      const oldCleanupEntered = yield* Deferred.make<void>()
      const releaseOldCleanup = yield* Deferred.make<void>()
      let oldLateDeliveryRan = false

      // Start J1 with a delayed interruption cleanup that spawns a late same-session delivery
      yield* jobs.start({
        id: reusedId,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Effect.acquireUseRelease(
          Deferred.succeed(oldJobStarted, undefined),
          () => Effect.never,
          () =>
            Deferred.succeed(oldCleanupEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseOldCleanup)),
              Effect.andThen(
                runState.trackDelivery(
                  root.id,
                  runState
                    .ensureRunning(
                      root.id,
                      Effect.succeed(fallbackResult),
                      Effect.sync(() => {
                        oldLateDeliveryRan = true
                        return fallbackResult
                      }),
                    )
                    .pipe(Effect.andThen(Effect.never)),
                ),
              ),
            ),
        ).pipe(Effect.as("old-done")),
      })
      yield* Deferred.await(oldJobStarted).pipe(Effect.timeout("2 seconds"))

      // Direct cancel marks J1 terminal in the registry while J1's cleanup remains physically live
      const directCancelFiber = yield* jobs.cancel(reusedId).pipe(Effect.forkChild)
      yield* Deferred.await(oldCleanupEntered).pipe(Effect.timeout("2 seconds"))

      // Start replacement job J2 reusing the exact same ID, overwriting the registry entry
      const replStarted = yield* Deferred.make<void>()
      yield* jobs.start({
        id: reusedId,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Deferred.succeed(replStarted, undefined).pipe(Effect.andThen(Effect.never), Effect.as("repl-done")),
      })
      yield* Deferred.await(replStarted).pipe(Effect.timeout("2 seconds"))

      // snapshotTokens must still include the superseded J1 lifecycle token alongside J2
      const snapTokens = yield* jobs.snapshotTokens((j) => j.metadata?.sessionId === root.id)
      expect(snapTokens.size).toBe(2)

      // Tree cancel must wait for J1's superseded live lifecycle to settle before returning
      let treeCancelFinished = false
      const treeCancelFiber = yield* runState
        .cancel(root.id)
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              treeCancelFinished = true
            }),
          ),
          Effect.forkChild,
        )

      yield* Effect.sleep("25 millis")
      expect(treeCancelFinished).toBe(false)

      yield* Deferred.succeed(releaseOldCleanup, undefined)
      yield* Fiber.join(treeCancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(directCancelFiber).pipe(Effect.timeout("2 seconds"))
      expect(treeCancelFinished).toBe(true)
      expect(oldLateDeliveryRan).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
    }),
  )

  it.instance("SessionRunState.cancel expands transitive persisted grandchildren before job teardown so grandchild cleanup wake does not deadlock", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "transitive-grandchild-root" })
      const child = yield* sessions.create({ title: "transitive-grandchild-child", parentID: root.id })
      const grandchild = yield* sessions.create({ title: "transitive-grandchild-leaf", parentID: child.id })

      const jobStarted = yield* Deferred.make<void>()
      let grandchildWorkRan = false
      let grandchildReturnedFallback = false

      yield* jobs.start({
        id: `job_grandchild_${root.id}`,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Effect.acquireUseRelease(
          Deferred.succeed(jobStarted, undefined),
          () => Effect.never,
          () =>
            Effect.gen(function* () {
              const res = yield* runState.ensureRunning(
                grandchild.id,
                Effect.succeed(fallbackResult),
                Effect.sync(() => {
                  grandchildWorkRan = true
                  return fallbackResult
                }).pipe(Effect.andThen(Effect.never)),
              )
              if (res === fallbackResult) grandchildReturnedFallback = true
            }),
        ).pipe(Effect.as("done")),
      })
      yield* Deferred.await(jobStarted).pipe(Effect.timeout("2 seconds"))

      yield* runState.cancel(root.id).pipe(Effect.timeout("2 seconds"))
      expect(grandchildReturnedFallback).toBe(true)
      expect(grandchildWorkRan).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
    }),
  )

  it.instance("hook-triggered cancel inside InRunnerHook preserves ownership until cancelled root worker finishes and drains late S3 delivery", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const events = yield* EventV2Bridge.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "hook-cancel-deferred-root" })
      const child = yield* sessions.create({ title: "hook-cancel-deferred-child", parentID: root.id })

      const rootEntered = yield* Deferred.make<void>()
      const rootFinalizerRan = yield* Deferred.make<void>()
      const hookCancelDone = yield* Deferred.make<void>()
      let lateDeliveryRunExecuted = false
      let firedHookCancel = false

      const rootFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(rootEntered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sleep("25 millis").pipe(
                Effect.andThen(
                  runState.trackDelivery(
                    root.id,
                    runState
                      .ensureRunning(
                        root.id,
                        Effect.succeed(fallbackResult),
                        Effect.sync(() => {
                          lateDeliveryRunExecuted = true
                          return fallbackResult
                        }),
                      )
                      .pipe(Effect.andThen(Effect.never)),
                  ),
                ),
                Effect.andThen(Deferred.succeed(rootFinalizerRan, undefined)),
              ),
            ),
            Effect.as(fallbackResult),
          ),
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(rootEntered).pipe(Effect.timeout("2 seconds"))

      // Trigger cancel(root) inside child's onBusy hook (InRunnerHook = true)
      const offBusy = yield* events.listen((ev) =>
        Effect.gen(function* () {
          if (firedHookCancel || ev.type !== SessionStatus.Event.Status.type) return
          const d = ev.data as { readonly sessionID?: string; readonly status?: { readonly type?: string } }
          if (d.sessionID !== child.id || d.status?.type !== "busy") return
          firedHookCancel = true
          yield* runState.cancel(root.id)
          yield* Deferred.succeed(hookCancelDone, undefined)
        }),
      )

      yield* Effect.gen(function* () {
        const childFiber = yield* runState
          .ensureRunning(child.id, Effect.succeed(fallbackResult), Effect.never)
          .pipe(Effect.exit, Effect.forkChild)

        yield* Deferred.await(hookCancelDone).pipe(Effect.timeout("2 seconds"))
        yield* Deferred.await(rootFinalizerRan).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.await(rootFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.await(childFiber).pipe(Effect.timeout("2 seconds"))
        yield* Effect.sleep("25 millis")
        expect(lateDeliveryRunExecuted).toBe(false)
        expect(yield* activity.activeCount(root.id)).toBe(0)
        expect(yield* runState.diagnostics()).toEqual({
          activeCancelScanCount: 0,
          activeCancelOwnerCount: 0,
          activeAdmissionCount: 0,
        })
      }).pipe(Effect.ensuring(offBusy))
    }),
  )

  it.instance("hook-triggered cancel inside InRunnerHook preserves ownership across non-self BackgroundJob and S1a admission finalizers", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "hook-cancel-job-adm-root" })

      const jobStarted = yield* Deferred.make<void>()
      const jobFinalizerRan = yield* Deferred.make<void>()
      const admEntered = yield* Deferred.make<void>()
      const admFinalizerRan = yield* Deferred.make<void>()
      let lateRunExecuted = false

      yield* jobs.start({
        id: `job_hook_defer_${root.id}`,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Effect.acquireUseRelease(
          Deferred.succeed(jobStarted, undefined),
          () => Effect.never,
          () =>
            Effect.sleep("25 millis").pipe(
              Effect.andThen(
                runState.trackDelivery(
                  root.id,
                  runState
                    .ensureRunning(
                      root.id,
                      Effect.succeed(fallbackResult),
                      Effect.sync(() => {
                        lateRunExecuted = true
                        return fallbackResult
                      }),
                    )
                    .pipe(Effect.andThen(Effect.never)),
                ),
              ),
              Effect.andThen(Deferred.succeed(jobFinalizerRan, undefined)),
            ),
        ).pipe(Effect.as("done")),
      })
      yield* Deferred.await(jobStarted).pipe(Effect.timeout("2 seconds"))

      const admFiber = yield* runState
        .withPromptAdmission(
          root.id,
          MessageID.ascending(),
          Deferred.succeed(admEntered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sleep("25 millis").pipe(
                Effect.andThen(runState.trackDelivery(root.id, Effect.never)),
                Effect.andThen(Deferred.succeed(admFinalizerRan, undefined)),
              ),
            ),
          ),
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(admEntered).pipe(Effect.timeout("2 seconds"))

      // Trigger cancel(root) from inside DrainGuard.withRunnerHook (InRunnerHook = true)
      yield* DrainGuard.withRunnerHook(runState.cancel(root.id))
      yield* Deferred.await(jobFinalizerRan).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.await(admFinalizerRan).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.await(admFiber).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("25 millis")

      expect(lateRunExecuted).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.live("pending-only hook cancellation behind a long-lived replacement shell pops pending slot outside hook and releases ownership immediately", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      const shellEntered = yield* Deferred.make<void>()
      const releaseShell = yield* Deferred.make<void>()
      const runner = Runner.make<string>(scope, { onInterrupt: Effect.succeed("cancelled-pending") })

      const shellFiber = yield* runner
        .startShell(
          Deferred.succeed(shellEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseShell)),
            Effect.as("indep-shell-ok"),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(shellEntered).pipe(Effect.timeout("2 seconds"))

      // Queue a matching pending run behind the independent replacement shell
      const pendingOwner: DrainGuard.DrainOwner = { creatorSessionID: "desc_child" }
      const pendingFiber = yield* DrainGuard.withDetachedOwner(
        pendingOwner,
        runner.ensureRunning(Effect.succeed("should-not-run")),
      ).pipe(Effect.forkChild)
      yield* Effect.sleep("15 millis")
      expect(runner.state._tag).toBe("ShellThenRun")

      const deferredCleanups: Array<() => Effect.Effect<void>> = []
      const hookRes = yield* DrainGuard.withRunnerHook(
        runner.cancelMatching((m) => m.creatorSessionID === "desc_child", {
          onDeferredSelfClose: (_tok, close) => {
            deferredCleanups.push(close)
          },
        }),
      )
      expect(hookRes).toEqual({ tag: "ShellThenRun", progressed: true })
      expect(deferredCleanups.length).toBe(1)

      // Run deferred cleanup OUTSIDE InRunnerHook while the independent shell is STILL running!
      yield* deferredCleanups[0]!().pipe(Effect.timeout("2 seconds"))
      expect(runner.state._tag).toBe("Shell")
      expect(yield* Fiber.join(pendingFiber).pipe(Effect.timeout("2 seconds"))).toBe("cancelled-pending")
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)

      // Independent shell finishes undisturbed
      yield* Deferred.succeed(releaseShell, undefined)
      expect(yield* Fiber.join(shellFiber).pipe(Effect.timeout("2 seconds"))).toBe("indep-shell-ok")
      yield* Scope.close(scope, Exit.void)
    }),
  )

  it.instance("superseded non-running physically live BackgroundJob triggers fixpoint progress via onDrained and cancels late finalizer delivery", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "superseded-ondrained-progress-root" })
      const unrelated = yield* sessions.create({ title: "superseded-ondrained-unrelated" })
      const jobId = `job_ondrained_${root.id}`

      const rootStarted = yield* Deferred.make<void>()
      const job1Started = yield* Deferred.make<void>()
      const job1CleanupEntered = yield* Deferred.make<void>()
      const releaseJob1Cleanup = yield* Deferred.make<void>()
      const job2Started = yield* Deferred.make<void>()
      const releaseJob2 = yield* Deferred.make<void>()
      let job2Cancelled = false
      let lateDeliveryRan = false
      const lateJobStarted = yield* Deferred.make<void>()
      const lateJobCancelled = yield* Deferred.make<boolean>()
      let directCancelFiber: Fiber.Fiber<BackgroundJob.Info | undefined> | undefined

      // Start an active root runner whose interruption finalizer creates a new child, starts J1 on it,
      // directly cancels J1 (leaving J1 non-running & physically live), and overwrites jobId with unrelated J2.
      // Because child2 is only created during rootPhase, J1 is discovered strictly inside pass = 0 of the
      // convergence loop (after the initial rootPhase/stopTree(false)), so pass = 1 ONLY runs because onDrained
      // reports progress for draining the superseded non-running lifecycle J1!
      const rootFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Effect.acquireUseRelease(
            Deferred.succeed(rootStarted, undefined),
            () => Effect.never,
            () =>
              Effect.gen(function* () {
                // Let the initial concurrent stopTree(false) pass complete before creating child + J1
                // so J1 is strictly discovered and drained inside convergence pass 0.
                yield* Effect.sleep("15 millis")
                const child = yield* sessions.create({ title: "superseded-ondrained-child", parentID: root.id })
                yield* jobs.start({
                  id: jobId,
                  type: "shell",
                  metadata: { sessionId: child.id },
                  run: Effect.acquireUseRelease(
                    Deferred.succeed(job1Started, undefined),
                    () => Effect.never,
                    () =>
                      Deferred.succeed(job1CleanupEntered, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseJob1Cleanup)),
                        Effect.andThen(
                          runState.trackDelivery(
                            root.id,
                            Effect.sync(() => {
                              lateDeliveryRan = true
                            }),
                          ),
                        ),
                        Effect.andThen(
                          jobs.start({
                            id: `job_ondrained_late_${child.id}`,
                            type: "shell",
                            metadata: { sessionId: root.id },
                            run: Deferred.succeed(lateJobStarted, undefined).pipe(
                              Effect.andThen(Effect.never),
                              Effect.onInterrupt(() => Deferred.succeed(lateJobCancelled, true).pipe(Effect.asVoid)),
                              Effect.as("never"),
                            ),
                          }),
                        ),
                        Effect.andThen(Deferred.await(lateJobStarted)),
                      ),
                  ).pipe(Effect.as("j1-done")),
                })
                yield* Deferred.await(job1Started).pipe(Effect.timeout("2 seconds"))
                // Directly cancel J1 immediately so it becomes terminal while remaining physically live in state.liveLifecycles
                directCancelFiber = yield* Effect.forkDetach(jobs.cancel(jobId), { startImmediately: true })
                yield* Deferred.await(job1CleanupEntered).pipe(Effect.timeout("2 seconds"))
                expect((yield* jobs.get(jobId))?.status).toBe("cancelled")
                // Overwrite the same jobId in state.jobs with an independent replacement job J2
                yield* jobs.start({
                  id: jobId,
                  type: "shell",
                  metadata: { sessionId: unrelated.id },
                  run: Deferred.succeed(job2Started, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseJob2)),
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        job2Cancelled = true
                      }),
                    ),
                    Effect.as("j2-done"),
                  ),
                })
                yield* Deferred.await(job2Started).pipe(Effect.timeout("2 seconds"))
              }).pipe(Effect.orDie),
          ).pipe(Effect.as(fallbackResult)),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(rootStarted).pipe(Effect.timeout("2 seconds"))

      // Trigger tree cancel: rootPhase stops rootFiber -> rootFiber finalizer sets up superseded J1 + J2 ->
      // convergence pass 0 drains J1 (wasMarked = false, triggers onDrained) -> pass 1 cancels lateJob!
      const treeCancel = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(job2Started).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("25 millis")
      yield* Deferred.succeed(releaseJob1Cleanup, undefined)

      yield* Fiber.join(treeCancel).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(rootFiber).pipe(Effect.timeout("2 seconds"))
      if (directCancelFiber !== undefined) {
        yield* Fiber.join(directCancelFiber).pipe(Effect.timeout("2 seconds"))
      }
      expect(lateDeliveryRan).toBe(false)
      expect(yield* Deferred.await(lateJobCancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)
      expect(job2Cancelled).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })

      yield* Deferred.succeed(releaseJob2, undefined)
      const waitedJ2 = yield* jobs.wait({ id: jobId }).pipe(Effect.timeout("2 seconds"))
      expect(waitedJ2.info?.status).toBe("completed")
    }),
  )

  it.instance("standalone self-cancelling S1a admission defers ownership until interruption finalizer and follow-up cancel drain late S3 delivery", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const events = yield* EventV2Bridge.Service
      const root = yield* sessions.create({ title: "standalone-s1a-self-cancel-root" })
      const msgID = MessageID.ascending()

      const lateJobStarted = yield* Deferred.make<void>()
      const lateJobCancelled = yield* Deferred.make<boolean>()
      let lateDeliveryRan = false
      let ownershipHeldDuringFinalizer = false

      const unsub = yield* events.listen((ev) => {
        if (ev.type !== TestDurablePersistEvent.type) return Effect.void
        const d = ev.data as { id?: string; value?: string }
        if (d.id !== root.id || d.value !== "standalone-s1a-self-cancel") return Effect.void
        return runState.cancel(root.id).pipe(Effect.asVoid)
      })

      const admExit = yield* runState
        .withPromptAdmission(
          root.id,
          msgID,
          runState
            .beginPersistence(root.id, () =>
              events.publish(TestDurablePersistEvent, { id: root.id, value: "standalone-s1a-self-cancel" }),
            )
            .pipe(
              Effect.onInterrupt(() =>
                Effect.sleep("30 millis").pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      ownershipHeldDuringFinalizer = runState.isCancellingSession(root.id)
                    }),
                  ),
                  Effect.andThen(
                    runState.trackDelivery(
                      root.id,
                      Effect.sync(() => {
                        lateDeliveryRan = true
                      }),
                    ),
                  ),
                  Effect.andThen(
                    jobs.start({
                      id: `job_self_s1a_late_${root.id}`,
                      type: "shell",
                      metadata: { sessionId: root.id },
                      run: Deferred.succeed(lateJobStarted, undefined).pipe(
                        Effect.andThen(Effect.never),
                        Effect.onInterrupt(() => Deferred.succeed(lateJobCancelled, true).pipe(Effect.asVoid)),
                        Effect.as("never"),
                      ),
                    }),
                  ),
                  Effect.andThen(Deferred.await(lateJobStarted)),
                ),
              ),
            ),
        )
        .pipe(Effect.exit, Effect.ensuring(unsub))

      expect(Exit.isFailure(admExit)).toBe(true)
      expect(ownershipHeldDuringFinalizer).toBe(true)
      yield* Deferred.await(lateJobStarted).pipe(Effect.timeout("2 seconds"))
      expect(yield* Deferred.await(lateJobCancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)

      // Wait for deferred self-cleanup follow-up to complete and release ownership
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline) {
        const diag = yield* runState.diagnostics()
        const active = yield* activity.activeCount(root.id)
        if (diag.activeCancelScanCount === 0 && diag.activeCancelOwnerCount === 0 && active === 0) break
        yield* Effect.sleep("10 millis")
      }
      expect(lateDeliveryRan).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.instance("terminal physically live BackgroundJob finalizer awaiting same-session ensureRunning does not deadlock tree cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "terminal-live-job-finalizer-root" })
      const jobId = `job_terminal_live_${root.id}`

      const failBranch0 = yield* Deferred.make<void>()
      const branch1Started = yield* Deferred.make<void>()
      const finalizerEntered = yield* Deferred.make<void>()
      const releaseFinalizer = yield* Deferred.make<void>()
      const wakeInterrupted = yield* Deferred.make<boolean>()

      yield* Effect.gen(function* () {
        // Branch 0 fails -> job transitions to terminal status "error" while extended Branch 1's
        // interruption finalizer stays physically live in lc.workScope and awaits ensureRunning(root.id, Effect.never).
        yield* jobs.start({
          id: jobId,
          type: "shell",
          metadata: { sessionId: root.id },
          run: Deferred.await(failBranch0).pipe(Effect.andThen(Effect.fail(new Error("branch0-boom")))),
        })
        yield* jobs.extend({
          id: jobId,
          run: Effect.acquireUseRelease(
            Deferred.succeed(branch1Started, undefined),
            () => Effect.never,
            () =>
              Deferred.succeed(finalizerEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFinalizer)),
                Effect.andThen(
                  runState
                    .ensureRunning(
                      root.id,
                      Deferred.succeed(wakeInterrupted, true).pipe(Effect.as(fallbackResult)),
                      Effect.never.pipe(Effect.as(fallbackResult)),
                    )
                    .pipe(Effect.ignore),
                ),
              ),
          ).pipe(Effect.as("branch1-done")),
        })

        // Trigger branch 0 failure -> wait until job is already terminal ("error") while branch 1's cleanup is active
        yield* Deferred.succeed(failBranch0, undefined)
        const waitRes = yield* jobs.wait({ id: jobId }).pipe(Effect.timeout("2 seconds"))
        expect(waitRes.info?.status).toBe("error")
        yield* Deferred.await(finalizerEntered).pipe(Effect.timeout("2 seconds"))
        expect((yield* jobs.get(jobId))?.status).toBe("error")

        const treeCancel = yield* runState.cancel(root.id).pipe(Effect.forkChild)
        yield* Effect.sleep("20 millis")
        yield* Deferred.succeed(releaseFinalizer, undefined)

        // Tree cancel must NOT deadlock; terminal job snapshot stays "error", and wake gets re-cancelled.
        yield* Fiber.join(treeCancel).pipe(Effect.timeout("2 seconds"))
        expect(yield* Deferred.await(wakeInterrupted).pipe(Effect.timeout("2 seconds"))).toBe(true)
        expect((yield* jobs.get(jobId))?.status).toBe("error")
        expect(yield* activity.activeCount(root.id)).toBe(0)
        expect(yield* runState.diagnostics()).toEqual({
          activeCancelScanCount: 0,
          activeCancelOwnerCount: 0,
          activeAdmissionCount: 0,
        })
      }).pipe(Effect.ensuring(Deferred.succeed(releaseFinalizer, undefined).pipe(Effect.asVoid)))
    }),
  )

  it.instance("background shell started by original root runner retiring during expandDescendants is cancelled via scan-origin stamping while independent shell survives", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service
      const root = yield* sessions.create({ title: "origin-owner-token-root" })

      const expandEntered = yield* Deferred.make<void>()
      const resumeExpand = yield* Deferred.make<void>()
      const releaseIndep = yield* Deferred.make<void>()
      let gatedOnce = false

      const wrappedSessions = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (id === root.id && !gatedOnce) {
              gatedOnce = true
              yield* Deferred.succeed(expandEntered, undefined)
              yield* Deferred.await(resumeExpand)
            }
            return yield* sessions.children(id)
          }),
      })

      const runStateLayer = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrappedSessions)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const memoMap = yield* Layer.makeMemoMap
          const ctx = yield* Layer.buildWithMemoMap(runStateLayer, memoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)

          const runnerStarted = yield* Deferred.make<void>()
          const releaseRunner = yield* Deferred.make<void>()
          const escapedStarted = yield* Deferred.make<void>()
          const escapedCancelled = yield* Deferred.make<boolean>()
          const indepStarted = yield* Deferred.make<void>()
          let indepCancelled = false
          const escapedJobId = `job_escaped_${root.id}`
          const indepJobId = `job_indep_${root.id}`

          const runnerFiber = yield* runState
            .ensureRunning(
              root.id,
              Effect.succeed(fallbackResult),
              Effect.gen(function* () {
                yield* Deferred.succeed(runnerStarted, undefined)
                yield* Deferred.await(releaseRunner)
                // Start a same-session background shell and return cleanly (without ever being marked cancelled)
                yield* jobs.start({
                  id: escapedJobId,
                  type: "shell",
                  metadata: { sessionId: root.id },
                  run: Deferred.succeed(escapedStarted, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(escapedCancelled, true).pipe(Effect.asVoid)),
                    Effect.as("never"),
                  ),
                })
                return fallbackResult
              }),
            )
            .pipe(Effect.forkChild)
          yield* Deferred.await(runnerStarted).pipe(Effect.timeout("2 seconds"))

          // Start tree cancel: snapshots origRootLifetimeTokens = { runnerLifetime }, then suspends in expandDescendants()
          const treeCancel = yield* runState.cancel(root.id).pipe(Effect.forkChild)
          yield* Deferred.await(expandEntered).pipe(Effect.timeout("2 seconds"))

          // While expandDescendants() is paused, release the original runner so it spawns escapedJob and retires cleanly,
          // AND concurrently start an independent replacement job on root from outside the original runner.
          yield* Deferred.succeed(releaseRunner, undefined)
          yield* Deferred.await(escapedStarted).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(runnerFiber).pipe(Effect.timeout("2 seconds"))
          yield* jobs.start({
            id: indepJobId,
            type: "shell",
            metadata: { sessionId: root.id },
            run: Deferred.succeed(indepStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseIndep)),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  indepCancelled = true
                }),
              ),
              Effect.as("indep-ok"),
            ),
          })
          yield* Deferred.await(indepStarted).pipe(Effect.timeout("2 seconds"))

          // Resume expandDescendants() -> escapedJob MUST be cancelled via scan-origin stamping while indepJob survives!
          yield* Deferred.succeed(resumeExpand, undefined)
          yield* Fiber.join(treeCancel).pipe(Effect.timeout("2 seconds"))
          expect(yield* Deferred.await(escapedCancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)
          expect(indepCancelled).toBe(false)
          expect((yield* jobs.get(indepJobId))?.status).toBe("running")

          yield* Deferred.succeed(releaseIndep, undefined)
          const indepRes = yield* jobs.wait({ id: indepJobId }).pipe(Effect.timeout("2 seconds"))
          expect(indepRes.info?.status).toBe("completed")
          expect(yield* activity.activeCount(root.id)).toBe(0)
          expect(yield* runState.diagnostics()).toEqual({
            activeCancelScanCount: 0,
            activeCancelOwnerCount: 0,
            activeAdmissionCount: 0,
          })
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(resumeExpand, undefined).pipe(
              Effect.andThen(Deferred.succeed(releaseIndep, undefined)),
              Effect.asVoid,
            ),
          ),
        ),
      )
    }),
  )

  it.instance("delivery-originated Turn 2+ runner and original S3 delivery / S1a admission retiring during expandDescendants still cancel spawned work via scan origin stamping", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service
      const parent = yield* sessions.create({ title: "scan-origin-parent" })
      const child = yield* sessions.create({ title: "scan-origin-child", parentID: parent.id })

      const expandEntered = yield* Deferred.make<void>()
      const resumeExpand = yield* Deferred.make<void>()
      const releaseIndep = yield* Deferred.make<void>()
      let gateTarget: SessionID | undefined
      let gatedOnce = false

      const wrappedSessions = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (gateTarget !== undefined && id === gateTarget && !gatedOnce) {
              gatedOnce = true
              yield* Deferred.succeed(expandEntered, undefined)
              yield* Deferred.await(resumeExpand)
            }
            return yield* sessions.children(id)
          }),
      })

      const runStateLayer = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrappedSessions)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const memoMap = yield* Layer.makeMemoMap
          const ctx = yield* Layer.buildWithMemoMap(runStateLayer, memoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)

          // Case 1: Parent runner P delivers to child C; C's runner R2 (Turn 2 / delivery-originated) starts a shell J2
          // and retires cleanly during cancel(C)'s expandDescendants(). J2 MUST be cancelled while independent J_indep survives.
          const r2Started = yield* Deferred.make<void>()
          const releaseR2 = yield* Deferred.make<void>()
          const r2Done = yield* Deferred.make<void>()
          const j2Started = yield* Deferred.make<void>()
          const j2Cancelled = yield* Deferred.make<boolean>()
          const indepStarted = yield* Deferred.make<void>()
          let indepCancelled = false
          const j2Id = `job_turn2_escaped_${child.id}`
          const indepId = `job_turn2_indep_${child.id}`

          yield* runState.ensureRunning(
            parent.id,
            Effect.succeed(fallbackResult),
            runState
              .trackDelivery(
                child.id,
                runState
                  .ensureRunning(
                    child.id,
                    Effect.succeed(fallbackResult),
                    Effect.gen(function* () {
                      yield* Deferred.succeed(r2Started, undefined)
                      yield* Deferred.await(releaseR2)
                      yield* jobs.start({
                        id: j2Id,
                        type: "shell",
                        metadata: { sessionId: child.id },
                        run: Deferred.succeed(j2Started, undefined).pipe(
                          Effect.andThen(Effect.never),
                          Effect.onInterrupt(() => Deferred.succeed(j2Cancelled, true).pipe(Effect.asVoid)),
                          Effect.as("never"),
                        ),
                      })
                      return fallbackResult
                    }),
                  )
                  .pipe(Effect.ensuring(Deferred.succeed(r2Done, undefined).pipe(Effect.asVoid)), Effect.asVoid),
              )
              .pipe(Effect.as(fallbackResult)),
          )
          yield* Deferred.await(r2Started).pipe(Effect.timeout("2 seconds"))

          gateTarget = child.id
          const cancelChild = yield* runState.cancel(child.id).pipe(Effect.forkChild)
          yield* Deferred.await(expandEntered).pipe(Effect.timeout("2 seconds"))

          yield* Deferred.succeed(releaseR2, undefined)
          yield* Deferred.await(j2Started).pipe(Effect.timeout("2 seconds"))
          yield* Deferred.await(r2Done).pipe(Effect.timeout("2 seconds"))
          yield* jobs.start({
            id: indepId,
            type: "shell",
            metadata: { sessionId: child.id },
            run: Deferred.succeed(indepStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseIndep)),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  indepCancelled = true
                }),
              ),
              Effect.as("indep-ok"),
            ),
          })
          yield* Deferred.await(indepStarted).pipe(Effect.timeout("2 seconds"))

          yield* Deferred.succeed(resumeExpand, undefined)
          yield* Fiber.join(cancelChild).pipe(Effect.timeout("2 seconds"))
          expect(yield* Deferred.await(j2Cancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)
          expect(indepCancelled).toBe(false)

          yield* Deferred.succeed(releaseIndep, undefined)
          yield* jobs.wait({ id: indepId }).pipe(Effect.timeout("2 seconds"))

          // Case 2: Original root S3 delivery D0 and S1a admission A0 run during expandDescendants()
          // and retire cleanly: D0's spawned shell is cancelled via scan origin stamping, while
          // A0's same-session delivery and delivery onto an undiscovered descendant are both
          // rejected immediately before execution via ancestor target matching.
          const root2 = yield* sessions.create({ title: "scan-origin-s3-s1a" })
          const lateChild = yield* sessions.create({ title: "scan-origin-late-child", parentID: root2.id })
          const expand2Entered = yield* Deferred.make<void>()
          const resumeExpand2 = yield* Deferred.make<void>()
          const d0Started = yield* Deferred.make<void>()
          const releaseD0 = yield* Deferred.make<void>()
          const d0Done = yield* Deferred.make<void>()
          const jFromD0Started = yield* Deferred.make<void>()
          const jFromD0Cancelled = yield* Deferred.make<boolean>()
          const a0Started = yield* Deferred.make<void>()
          const releaseA0 = yield* Deferred.make<void>()
          let sameSessionFromA0Ran = false
          let childDelFromA0Ran = false

          const wrappedSessions2 = Session.Service.of({
            ...sessions,
            children: (id) =>
              Effect.gen(function* () {
                if (id === root2.id) {
                  yield* Deferred.succeed(expand2Entered, undefined)
                  yield* Deferred.await(resumeExpand2)
                }
                return yield* sessions.children(id)
              }),
          })
          const runStateLayer2 = LayerNode.compile(SessionRunState.node, [
            [Session.node, Layer.succeed(Session.Service, wrappedSessions2)],
            [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
            [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
            [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
            [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
          ])
          const ctx2 = yield* Layer.buildWithMemoMap(runStateLayer2, yield* Layer.makeMemoMap, scope)
          const runState2 = Context.get(ctx2, SessionRunState.Service)

          yield* runState2.trackDelivery(
            root2.id,
            Effect.gen(function* () {
              yield* Deferred.succeed(d0Started, undefined)
              yield* Deferred.await(releaseD0)
              yield* jobs.start({
                id: `job_from_d0_${root2.id}`,
                type: "shell",
                metadata: { sessionId: root2.id },
                run: Deferred.succeed(jFromD0Started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(jFromD0Cancelled, true).pipe(Effect.asVoid)),
                  Effect.as("never"),
                ),
              })
            }).pipe(Effect.ensuring(Deferred.succeed(d0Done, undefined).pipe(Effect.asVoid))),
          )
          const a0Fiber = yield* runState2
            .withPromptAdmission(
              root2.id,
              MessageID.ascending(),
              Effect.gen(function* () {
                yield* Deferred.succeed(a0Started, undefined)
                yield* Deferred.await(releaseA0)
                // Same-session delivery from stamped root S1a while cancel(root2) is active is rejected before start
                yield* runState2.trackDelivery(
                  root2.id,
                  Effect.sync(() => {
                    sameSessionFromA0Ran = true
                  }),
                )
                // Delivery onto not-yet-discovered descendant while cancel(root2) is active is
                // rejected immediately before start because root2 is in lateChild's ancestor chain
                yield* runState2.trackDelivery(
                  lateChild.id,
                  Effect.sync(() => {
                    childDelFromA0Ran = true
                  }),
                )
              }),
            )
            .pipe(Effect.forkChild)
          yield* Deferred.await(d0Started).pipe(Effect.timeout("2 seconds"))
          yield* Deferred.await(a0Started).pipe(Effect.timeout("2 seconds"))

          const cancelRoot2 = yield* runState2.cancel(root2.id).pipe(Effect.forkChild)
          yield* Deferred.await(expand2Entered).pipe(Effect.timeout("2 seconds"))

          yield* Deferred.succeed(releaseD0, undefined)
          yield* Deferred.succeed(releaseA0, undefined)
          yield* Deferred.await(jFromD0Started).pipe(Effect.timeout("2 seconds"))
          yield* Deferred.await(d0Done).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(a0Fiber).pipe(Effect.timeout("2 seconds"))

          yield* Deferred.succeed(resumeExpand2, undefined)
          yield* Fiber.join(cancelRoot2).pipe(Effect.timeout("2 seconds"))
          expect(sameSessionFromA0Ran).toBe(false)
          expect(childDelFromA0Ran).toBe(false)
          expect(yield* Deferred.await(jFromD0Cancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)
          expect(yield* activity.activeCount(root2.id)).toBe(0)
          expect(yield* runState2.diagnostics()).toEqual({
            activeCancelScanCount: 0,
            activeCancelOwnerCount: 0,
            activeAdmissionCount: 0,
          })
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(resumeExpand, undefined).pipe(
              Effect.andThen(Deferred.succeed(releaseIndep, undefined)),
              Effect.asVoid,
            ),
          ),
        ),
      )
    }),
  )

  it.instance("idle root background job entering finalizer ensureRunning during expandDescendants cancels matching runner via onClosing without deadlock", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service
      const root = yield* sessions.create({ title: "idle-root-job-expand-deadlock" })

      const expandEntered = yield* Deferred.make<void>()
      const resumeExpand = yield* Deferred.make<void>()
      const releaseJobBody = yield* Deferred.make<void>()
      let gatedOnce = false

      const wrappedSessions = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (id === root.id && !gatedOnce) {
              gatedOnce = true
              yield* Deferred.succeed(expandEntered, undefined)
              yield* Deferred.await(resumeExpand)
            }
            return yield* sessions.children(id)
          }),
      })

      const runStateLayer = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrappedSessions)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const ctx = yield* Layer.buildWithMemoMap(runStateLayer, yield* Layer.makeMemoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)

          const jobStarted = yield* Deferred.make<void>()
          const wakeEntered = yield* Deferred.make<void>()
          const wakeCancelled = yield* Deferred.make<boolean>()
          const jobId = `job_expand_finalizer_${root.id}`

          // Root is initially IDLE (no live runner), with one live background job J0 whose uninterruptible
          // ensuring finalizer awaits ensureRunning(root.id, ..., Effect.never).
          yield* jobs.start({
            id: jobId,
            type: "shell",
            metadata: { sessionId: root.id },
            run: Deferred.succeed(jobStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseJobBody)),
              Effect.ensuring(
                runState
                  .ensureRunning(
                    root.id,
                    Deferred.succeed(wakeCancelled, true).pipe(Effect.as(fallbackResult)),
                    Deferred.succeed(wakeEntered, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.as(fallbackResult),
                    ),
                  )
                  .pipe(Effect.ignore),
              ),
              Effect.as("done"),
            ),
          })
          yield* Deferred.await(jobStarted).pipe(Effect.timeout("2 seconds"))

          // Start tree cancel while root has NO live runner -> snapshots origRootLifetimeTokens = {},
          // origRootJobTokens = { J0 }, then suspends inside expandDescendants().
          const treeCancel = yield* runState.cancel(root.id).pipe(Effect.forkChild)
          yield* Deferred.await(expandEntered).pipe(Effect.timeout("2 seconds"))

          // While expandDescendants() is paused (and BEFORE J0 has explicitCancel = true), let J0 enter its
          // uninterruptible finalizer and start a blocking runner on root!
          yield* Deferred.succeed(releaseJobBody, undefined)
          yield* Deferred.await(wakeEntered).pipe(Effect.timeout("2 seconds"))

          // Resume expandDescendants() -> onClosing runs concurrently with job closure -> ZERO deadlock!
          yield* Deferred.succeed(resumeExpand, undefined)
          yield* Fiber.join(treeCancel).pipe(Effect.timeout("2 seconds"))
          expect(yield* Deferred.await(wakeCancelled).pipe(Effect.timeout("2 seconds"))).toBe(true)
          expect(yield* activity.activeCount(root.id)).toBe(0)
          expect(yield* runState.diagnostics()).toEqual({
            activeCancelScanCount: 0,
            activeCancelOwnerCount: 0,
            activeAdmissionCount: 0,
          })
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(resumeExpand, undefined).pipe(
              Effect.andThen(Deferred.succeed(releaseJobBody, undefined)),
              Effect.asVoid,
            ),
          ),
        ),
      )
    }),
  )

  it.instance("root runner interruption finalizer awaiting background.wait(job) does not deadlock SessionRunState.cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "runner-finalizer-waits-job" })

      const jobStarted = yield* Deferred.make<void>()
      const runnerStarted = yield* Deferred.make<void>()
      const waitCompleted = yield* Deferred.make<string>()
      const jobId = `job_awaited_by_runner_${root.id}`

      yield* jobs.start({
        id: jobId,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Deferred.succeed(jobStarted, undefined).pipe(Effect.andThen(Effect.never), Effect.as("never")),
      })
      yield* Deferred.await(jobStarted).pipe(Effect.timeout("2 seconds"))

      const runnerFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(runnerStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              jobs.wait({ id: jobId }).pipe(
                Effect.flatMap((res) => Deferred.succeed(waitCompleted, res.info?.status ?? "missing")),
                Effect.ignore,
              ),
            ),
            Effect.as(fallbackResult),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(runnerStarted).pipe(Effect.timeout("2 seconds"))

      yield* runState.cancel(root.id).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(runnerFiber).pipe(Effect.timeout("2 seconds"))
      expect(yield* Deferred.await(waitCompleted).pipe(Effect.timeout("2 seconds"))).toBe("cancelled")
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.instance("cancellation-derived withPromptAdmission (fresh and reuse) and trackDelivery on actively cancelling root are rejected before persistence while independent replacements succeed", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "cancel-derived-adm-del-reject" })

      const deliveryStarted = yield* Deferred.make<void>()
      const finalizerEntered = yield* Deferred.make<void>()
      const releaseFinalizer = yield* Deferred.make<void>()
      let freshPersisted = false
      let derivedDeliveryRan = false
      let freshExitInterrupted = false

      yield* runState.trackDelivery(
        root.id,
        Deferred.succeed(deliveryStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(finalizerEntered, undefined)
              // 1) Fresh noReply-style prompt admission + persistence from interrupted root delivery MUST be rejected
              const admExit = yield* runState
                .withPromptAdmission(
                  root.id,
                  MessageID.ascending(),
                  runState.beginPersistence(root.id, () =>
                    Effect.sync(() => {
                      freshPersisted = true
                    }),
                  ),
                )
                .pipe(Effect.exit)
              freshExitInterrupted = Exit.isFailure(admExit) && Cause.hasInterrupts(admExit.cause)

              // 2) Derived same-session delivery from interrupted root delivery MUST be rejected before execution
              yield* runState.trackDelivery(
                root.id,
                Effect.sync(() => {
                  derivedDeliveryRan = true
                }),
              )

              yield* Deferred.await(releaseFinalizer)
            }).pipe(Effect.ignore),
          ),
        ),
      )
      yield* Deferred.await(deliveryStarted).pipe(Effect.timeout("2 seconds"))

      // 3) Original root admission attempting nested admission reuse during cancel MUST also be rejected
      const origAdmStarted = yield* Deferred.make<void>()
      const triggerReuse = yield* Deferred.make<void>()
      let reuseWorkRan = false
      let reuseExitInterrupted = false
      const origAdmFiber = yield* runState
        .withPromptAdmission(
          root.id,
          MessageID.ascending(),
          Effect.gen(function* () {
            yield* Deferred.succeed(origAdmStarted, undefined)
            yield* Deferred.await(triggerReuse)
            const reuseExit = yield* runState
              .withPromptAdmission(
                root.id,
                undefined,
                Effect.sync(() => {
                  reuseWorkRan = true
                }),
              )
              .pipe(Effect.exit)
            reuseExitInterrupted = Exit.isFailure(reuseExit) && Cause.hasInterrupts(reuseExit.cause)
          }).pipe(Effect.uninterruptible),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(origAdmStarted).pipe(Effect.timeout("2 seconds"))

      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Deferred.await(finalizerEntered).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.succeed(triggerReuse, undefined)
      const origAdmExit = yield* Fiber.await(origAdmFiber).pipe(Effect.timeout("2 seconds"))
      expect(Exit.isSuccess(origAdmExit) || Cause.hasInterruptsOnly(origAdmExit.cause)).toBe(true)

      // 4) Independent replacement noReply admission + delivery during active cancel MUST still succeed
      let indepPersisted = false
      const indepDeliveryDone = yield* Deferred.make<boolean>()
      yield* runState
        .withPromptAdmission(
          root.id,
          MessageID.ascending(),
          runState.beginPersistence(root.id, () =>
            Effect.sync(() => {
              indepPersisted = true
            }),
          ),
        )
        .pipe(Effect.timeout("2 seconds"))
      yield* runState.trackDelivery(
        root.id,
        Deferred.succeed(indepDeliveryDone, true).pipe(Effect.asVoid),
      )
      expect(yield* Deferred.await(indepDeliveryDone).pipe(Effect.timeout("2 seconds"))).toBe(true)

      yield* Deferred.succeed(releaseFinalizer, undefined)
      yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("10 millis")

      expect(freshExitInterrupted).toBe(true)
      expect(freshPersisted).toBe(false)
      expect(derivedDeliveryRan).toBe(false)
      expect(reuseExitInterrupted).toBe(true)
      expect(reuseWorkRan).toBe(false)
      expect(indepPersisted).toBe(true)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.instance("runner interruption finalizer starting a background job and awaiting jobs.wait does not deadlock SessionRunState.cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "runner-finalizer-start-wait-job" })

      const runnerStarted = yield* Deferred.make<void>()
      const rootJobStatus = yield* Deferred.make<string>()
      const childJobStatus = yield* Deferred.make<string>()

      const runnerFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(runnerStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                const sameSessionJob = yield* jobs.start({
                  id: `job_fin_root_${root.id}`,
                  type: "shell",
                  metadata: { sessionId: root.id },
                  run: Effect.never.pipe(Effect.as("never")),
                })
                const waitedRoot = yield* jobs.wait({ id: sameSessionJob.id })
                yield* Deferred.succeed(rootJobStatus, waitedRoot.info?.status ?? "missing")

                const lateChild = yield* sessions.create({ title: "fin-late-child", parentID: root.id })
                const childJob = yield* jobs.start({
                  id: `job_fin_child_${lateChild.id}`,
                  type: "shell",
                  metadata: { sessionId: lateChild.id },
                  run: Effect.never.pipe(Effect.as("never")),
                })
                const waitedChild = yield* jobs.wait({ id: childJob.id })
                yield* Deferred.succeed(childJobStatus, waitedChild.info?.status ?? "missing")
              }).pipe(Effect.ignore),
            ),
            Effect.as(fallbackResult),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(runnerStarted).pipe(Effect.timeout("2 seconds"))

      yield* runState.cancel(root.id).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(runnerFiber).pipe(Effect.timeout("2 seconds"))

      expect(yield* Deferred.await(rootJobStatus).pipe(Effect.timeout("2 seconds"))).toBe("cancelled")
      expect(yield* Deferred.await(childJobStatus).pipe(Effect.timeout("2 seconds"))).toBe("cancelled")
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.instance("independent replacement prompt arriving during expandDescendants waits for doomed stamped runner to retire and runs its own turn", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service
      const root = yield* sessions.create({ title: "repl-during-expand-doomed-runner" })

      const expandEntered = yield* Deferred.make<void>()
      const resumeExpand = yield* Deferred.make<void>()
      let gatedOnce = false

      const wrappedSessions = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (id === root.id && !gatedOnce) {
              gatedOnce = true
              yield* Deferred.succeed(expandEntered, undefined)
              yield* Deferred.await(resumeExpand)
            }
            return yield* sessions.children(id)
          }),
      })

      const runStateLayer = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrappedSessions)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const ctx = yield* Layer.buildWithMemoMap(runStateLayer, yield* Layer.makeMemoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)

          const origStarted = yield* Deferred.make<void>()
          const replExecuted = yield* Deferred.make<boolean>()
          let replInterrupted = false

          const origFiber = yield* runState
            .ensureRunning(
              root.id,
              Effect.succeed(fallbackResult),
              Deferred.succeed(origStarted, undefined).pipe(Effect.andThen(Effect.never), Effect.as(fallbackResult)),
            )
            .pipe(Effect.forkChild)
          yield* Deferred.await(origStarted).pipe(Effect.timeout("2 seconds"))

          // Start cancel: stamps origFiber's lifetime with scanToken, then pauses inside expandDescendants()
          const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
          yield* Deferred.await(expandEntered).pipe(Effect.timeout("2 seconds"))

          // Independent replacement prompt arrives while origFiber is stamped (explicitCancel still false)
          const replFiber = yield* runState
            .withPromptAdmission(
              root.id,
              MessageID.ascending(),
              runState.ensureRunning(
                root.id,
                Effect.sync(() => {
                  replInterrupted = true
                  return fallbackResult
                }),
                Deferred.succeed(replExecuted, true).pipe(Effect.as(fallbackResult)),
              ),
            )
            .pipe(Effect.forkChild)
          yield* Effect.sleep("15 millis")

          yield* Deferred.succeed(resumeExpand, undefined)
          yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(origFiber).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(replFiber).pipe(Effect.timeout("2 seconds"))

          expect(replInterrupted).toBe(false)
          expect(yield* Deferred.await(replExecuted).pipe(Effect.timeout("2 seconds"))).toBe(true)
          yield* Effect.sleep("10 millis")
          expect(yield* activity.activeCount(root.id)).toBe(0)
          expect(yield* runState.diagnostics()).toEqual({
            activeCancelScanCount: 0,
            activeCancelOwnerCount: 0,
            activeAdmissionCount: 0,
          })
        }).pipe(Effect.ensuring(Deferred.succeed(resumeExpand, undefined).pipe(Effect.asVoid))),
      )
    }),
  )

  it.instance("stamped delivery suppressed before expandDescendants reports zero false infra errors and throwing local subscriber cannot block delivery done", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service
      const root = yield* sessions.create({ title: "stamped-del-no-false-infra" })

      const expandEntered = yield* Deferred.make<void>()
      const resumeExpand = yield* Deferred.make<void>()
      const releaseDel = yield* Deferred.make<void>()
      let gatedOnce = false
      const infraErrors: unknown[] = []

      const offInfra = events.listenSync((ev) => {
        if (ev.type === SessionV1.Event.Error.type) infraErrors.push(ev.data)
      })
      const offThrowingLocal = events.listenLocalSync?.((ev) => {
        if (ev.type === SessionTreeActivityEvent.Activity.type) {
          const data = ev.data as { readonly rootID?: string; readonly active?: number }
          if (data.rootID === root.id && data.active === 0) {
            throw new Error("throwing local subscriber on active:0")
          }
        }
      })

      const wrappedSessions = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (id === root.id && !gatedOnce) {
              gatedOnce = true
              yield* Deferred.succeed(expandEntered, undefined)
              yield* Deferred.await(resumeExpand)
            }
            return yield* sessions.children(id)
          }),
      })

      const runStateLayer = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrappedSessions)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const ctx = yield* Layer.buildWithMemoMap(runStateLayer, yield* Layer.makeMemoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)

          const delStarted = yield* Deferred.make<void>()

          // Existing delivery running before cancel; during expandDescendants it attempts withPromptAdmission
          // (rejected with Effect.interrupt because stamped!) -> must NOT publish a false infrastructure error!
          yield* runState.trackDelivery(
            root.id,
            Deferred.succeed(delStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDel)),
              Effect.andThen(runState.withPromptAdmission(root.id, MessageID.ascending(), Effect.void)),
            ),
          )
          yield* Deferred.await(delStarted).pipe(Effect.timeout("2 seconds"))

          const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
          yield* Deferred.await(expandEntered).pipe(Effect.timeout("2 seconds"))

          // Release delivery during expandDescendants (while cancelRequested is still false, only scan-stamped!)
          yield* Deferred.succeed(releaseDel, undefined)
          yield* Effect.sleep("25 millis")

          yield* Deferred.succeed(resumeExpand, undefined)
          yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))

          expect(infraErrors).toHaveLength(0)
          expect(yield* activity.activeCount(root.id)).toBe(0)
          expect(yield* runState.diagnostics()).toEqual({
            activeCancelScanCount: 0,
            activeCancelOwnerCount: 0,
            activeAdmissionCount: 0,
          })
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              offInfra()
              offThrowingLocal?.()
            }).pipe(
              Effect.andThen(Deferred.succeed(releaseDel, undefined)),
              Effect.andThen(Deferred.succeed(resumeExpand, undefined)),
              Effect.asVoid,
            ),
          ),
        ),
      )
    }),
  )

  it.instance("retiring ShellThenRun retains shell lease without false-zero valley and scan-stamped runner refuses shouldReArm continuation", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service

      // Part 1: Retiring ShellThenRun retains shell.lifetime credit across pending retirement & replacement retry
      const root1 = yield* sessions.create({ title: "retiring-shellthenrun-no-valley" })
      const expand1Entered = yield* Deferred.make<void>()
      const resumeExpand1 = yield* Deferred.make<void>()
      let gated1 = false
      const counts1: number[] = []
      const offCounts1 = events.onPublishedSync((ev) => {
        if (ev.type !== SessionTreeActivityEvent.Activity.type) return
        const d = ev.data as { readonly rootID?: string; readonly active?: number }
        if (d.rootID === root1.id && typeof d.active === "number") counts1.push(d.active)
      })
      const wrapped1 = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (id === root1.id && !gated1) {
              gated1 = true
              yield* Deferred.succeed(expand1Entered, undefined)
              yield* Deferred.await(resumeExpand1)
            }
            return yield* sessions.children(id)
          }),
      })
      const layer1 = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrapped1)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const ctx = yield* Layer.buildWithMemoMap(layer1, yield* Layer.makeMemoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)
          const shellReady = yield* Latch.make(false)
          const replStarted = yield* Deferred.make<void>()
          const releaseRepl = yield* Deferred.make<void>()

          const shFiber = yield* runState
            .startShell(
              root1.id,
              Effect.succeed(fallbackResult),
              shellReady.open.pipe(Effect.andThen(Effect.never), Effect.as(fallbackResult)),
              shellReady,
            )
            .pipe(Effect.forkChild)
          yield* shellReady.await.pipe(Effect.timeout("2 seconds"))

          // Queue original pending run behind shell -> ShellThenRun
          const origPending = yield* runState
            .ensureRunning(root1.id, Effect.succeed(fallbackResult), Effect.never)
            .pipe(Effect.forkChild)
          yield* Effect.sleep("15 millis")

          // Start cancel: stamps shell + origPending lifetimes, pauses inside expandDescendants()
          const cancelFiber = yield* runState.cancel(root1.id).pipe(Effect.forkChild)
          yield* Deferred.await(expand1Entered).pipe(Effect.timeout("2 seconds"))

          // Independent replacement calls ensureRunning directly (no S1a wrapper!) while ShellThenRun is retiring
          const replFiber = yield* runState
            .ensureRunning(
              root1.id,
              Effect.succeed(fallbackResult),
              Deferred.succeed(replStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRepl)),
                Effect.as(fallbackResult),
              ),
            )
            .pipe(Effect.forkChild)
          yield* Effect.sleep("15 millis")
          counts1.length = 0

          yield* Deferred.succeed(resumeExpand1, undefined)
          yield* Deferred.await(replStarted).pipe(Effect.timeout("2 seconds"))
          // Must NEVER dip to 0 between shell/pending retirement and replacement acquisition!
          expect(counts1.includes(0)).toBe(false)

          yield* Deferred.succeed(releaseRepl, undefined)
          yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(shFiber).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(origPending).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(replFiber).pipe(Effect.timeout("2 seconds"))
          yield* Effect.sleep("10 millis")
          expect(yield* activity.activeCount(root1.id)).toBe(0)
        }).pipe(
          Effect.ensuring(
            Effect.sync(offCounts1).pipe(
              Effect.andThen(Deferred.succeed(resumeExpand1, undefined)),
              Effect.asVoid,
            ),
          ),
        ),
      )

      // Part 2: Scan-stamped retiring runner refuses shouldReArm so it never consumes an independent replacement turn
      const root2 = yield* sessions.create({ title: "stamped-runner-no-rearm" })
      const expand2Entered = yield* Deferred.make<void>()
      const resumeExpand2 = yield* Deferred.make<void>()
      let gated2 = false
      const wrapped2 = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (id === root2.id && !gated2) {
              gated2 = true
              yield* Deferred.succeed(expand2Entered, undefined)
              yield* Deferred.await(resumeExpand2)
            }
            return yield* sessions.children(id)
          }),
      })
      const layer2 = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrapped2)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      const releaseOrig = yield* Deferred.make<void>()

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const ctx = yield* Layer.buildWithMemoMap(layer2, yield* Layer.makeMemoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)
          const origStarted = yield* Deferred.make<void>()
          const replRan = yield* Deferred.make<boolean>()
          let origTurns = 0
          let reArmChecks = 0

          const origFiber = yield* runState
            .ensureRunning(
              root2.id,
              Effect.succeed(fallbackResult),
              Effect.gen(function* () {
                origTurns += 1
                yield* Deferred.succeed(origStarted, undefined)
                yield* Deferred.await(releaseOrig)
                return fallbackResult
              }),
              Effect.sync(() => {
                reArmChecks += 1
                return true
              }),
            )
            .pipe(Effect.forkChild)
          yield* Deferred.await(origStarted).pipe(Effect.timeout("2 seconds"))

          const cancelFiber = yield* runState.cancel(root2.id).pipe(Effect.forkChild)
          yield* Deferred.await(expand2Entered).pipe(Effect.timeout("2 seconds"))

          // Independent replacement arrives while origFiber is scan-stamped; origFiber finishes Turn 1 cleanly.
          const replFiber = yield* runState
            .ensureRunning(root2.id, Effect.succeed(fallbackResult), Deferred.succeed(replRan, true).pipe(Effect.as(fallbackResult)))
            .pipe(Effect.forkChild)
          yield* Effect.sleep("10 millis")
          yield* Deferred.succeed(releaseOrig, undefined)

          yield* Deferred.succeed(resumeExpand2, undefined)
          yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(origFiber).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(replFiber).pipe(Effect.timeout("2 seconds"))

          expect(origTurns).toBe(1)
          expect(reArmChecks).toBe(0)
          expect(yield* Deferred.await(replRan).pipe(Effect.timeout("2 seconds"))).toBe(true)
          yield* Effect.sleep("10 millis")
          expect(yield* activity.activeCount(root2.id)).toBe(0)
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(releaseOrig, undefined).pipe(
              Effect.andThen(Deferred.succeed(resumeExpand2, undefined)),
              Effect.asVoid,
            ),
          ),
        ),
      )
    }),
  )

  it.instance("grandchild-created admission targeting parent is cancelled at persistence checkpoints once root cancel expands", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "gc-adm-root" })
      const child = yield* sessions.create({ title: "gc-adm-child", parentID: root.id })
      const grandchild = yield* sessions.create({ title: "gc-adm-grandchild", parentID: child.id })

      const admEntered = yield* Deferred.make<void>()
      const checkNow = yield* Deferred.make<void>()
      let persisted = false
      let cancelledAtCheck = false
      let persistInterrupted = false

      // Grandchild owner opens a pre-existing admission targeting parent (child) BEFORE root cancel starts
      const gcOwner: DrainGuard.DrainOwner = { kind: "runner", ownerSessionID: grandchild.id, creatorSessionID: grandchild.id }
      const admFiber = yield* runState
        .withPromptAdmission(
          child.id,
          MessageID.ascending(),
          Effect.gen(function* () {
            const check = yield* runState.getAdmissionCancelCheck(child.id)
            yield* Deferred.succeed(admEntered, undefined)
            yield* Deferred.await(checkNow)
            cancelledAtCheck = check()
            const exit = yield* runState
              .beginPersistence(child.id, () =>
                Effect.sync(() => {
                  persisted = true
                }),
              )
              .pipe(Effect.exit)
            persistInterrupted = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
          }).pipe(Effect.uninterruptible),
        )
        .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, gcOwner), Effect.forkChild)
      yield* Deferred.await(admEntered).pipe(Effect.timeout("2 seconds"))

      // Start root cancel: expands root -> child -> grandchild into activeCancelOwners
      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Effect.sleep("15 millis")
      yield* Deferred.succeed(checkNow, undefined)

      yield* Fiber.await(admFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))

      expect(cancelledAtCheck).toBe(true)
      expect(persistInterrupted).toBe(true)
      expect(persisted).toBe(false)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.instance("concurrent unrelated cancellations on session A and session B do not reject an independent replacement delivery from B to A", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service

      const sessA = yield* sessions.create({ title: "unrelated-cancel-a" })
      const sessB = yield* sessions.create({ title: "unrelated-cancel-b" })
      const expandAEntered = yield* Deferred.make<void>()
      const expandBEntered = yield* Deferred.make<void>()
      const resumeA = yield* Deferred.make<void>()
      const resumeB = yield* Deferred.make<void>()
      let gatedA = false
      let gatedB = false

      const wrappedSessions = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (id === sessA.id && !gatedA) {
              gatedA = true
              yield* Deferred.succeed(expandAEntered, undefined)
              yield* Deferred.await(resumeA)
            }
            if (id === sessB.id && !gatedB) {
              gatedB = true
              yield* Deferred.succeed(expandBEntered, undefined)
              yield* Deferred.await(resumeB)
            }
            return yield* sessions.children(id)
          }),
      })
      const layer = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrappedSessions)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const ctx = yield* Layer.buildWithMemoMap(layer, yield* Layer.makeMemoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)

          const cancelA = yield* runState.cancel(sessA.id).pipe(Effect.forkChild)
          const cancelB = yield* runState.cancel(sessB.id).pipe(Effect.forkChild)
          yield* Deferred.await(expandAEntered).pipe(Effect.timeout("2 seconds"))
          yield* Deferred.await(expandBEntered).pipe(Effect.timeout("2 seconds"))

          // Independent replacement runner in B (not stamped by scanA or scanB) delivers to A
          const deliveryRan = yield* Deferred.make<boolean>()
          const replOwnerB: DrainGuard.DrainOwner = {
            kind: "runner",
            ownerSessionID: sessB.id,
            creatorSessionID: sessB.id,
          }
          yield* runState
            .trackDelivery(sessA.id, Deferred.succeed(deliveryRan, true).pipe(Effect.asVoid))
            .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, replOwnerB))

          expect(yield* Deferred.await(deliveryRan).pipe(Effect.timeout("2 seconds"))).toBe(true)

          yield* Deferred.succeed(resumeA, undefined)
          yield* Deferred.succeed(resumeB, undefined)
          yield* Fiber.join(cancelA).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(cancelB).pipe(Effect.timeout("2 seconds"))

          yield* Effect.sleep("10 millis")
          expect(yield* activity.activeCount(sessA.id)).toBe(0)
          expect(yield* activity.activeCount(sessB.id)).toBe(0)
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(resumeA, undefined).pipe(
              Effect.andThen(Deferred.succeed(resumeB, undefined)),
              Effect.asVoid,
            ),
          ),
        ),
      )
    }),
  )

  it.instance("ShellThenRun shell finishing during expandDescendants cancels scan-stamped pending run without starting it while promoting independent pending run", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const activity = yield* SessionTreeActivity.Service
      const status = yield* SessionStatus.Service
      const events = yield* EventV2Bridge.Service

      const root1 = yield* sessions.create({ title: "str-promote-stamped" })
      const expandEntered = yield* Deferred.make<void>()
      const resumeExpand = yield* Deferred.make<void>()
      const releaseShell = yield* Deferred.make<void>()
      let gated = false

      const wrapped = Session.Service.of({
        ...sessions,
        children: (id) =>
          Effect.gen(function* () {
            if (id === root1.id && !gated) {
              gated = true
              yield* Deferred.succeed(expandEntered, undefined)
              yield* Deferred.await(resumeExpand)
            }
            return yield* sessions.children(id)
          }),
      })
      const layer = LayerNode.compile(SessionRunState.node, [
        [Session.node, Layer.succeed(Session.Service, wrapped)],
        [BackgroundJob.node, Layer.succeed(BackgroundJob.Service, jobs)],
        [SessionTreeActivity.node, Layer.succeed(SessionTreeActivity.Service, activity)],
        [SessionStatus.node, Layer.succeed(SessionStatus.Service, status)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          const ctx = yield* Layer.buildWithMemoMap(layer, yield* Layer.makeMemoMap, scope)
          const runState = Context.get(ctx, SessionRunState.Service)
          const shellStarted = yield* Deferred.make<void>()
          let stampedPendingRan = false
          let stampedPendingInterrupted = false

          const shFiber = yield* runState
            .startShell(
              root1.id,
              Effect.succeed(fallbackResult),
              Deferred.succeed(shellStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseShell)),
                Effect.as(fallbackResult),
              ),
            )
            .pipe(Effect.forkChild)
          yield* Deferred.await(shellStarted).pipe(Effect.timeout("2 seconds"))

          const pendingFiber = yield* runState
            .ensureRunning(
              root1.id,
              Effect.sync(() => {
                stampedPendingInterrupted = true
                return fallbackResult
              }),
              Effect.sync(() => {
                stampedPendingRan = true
                return fallbackResult
              }),
            )
            .pipe(Effect.forkChild)
          yield* Effect.sleep("10 millis")

          // Start cancel: stamps BOTH shell.lifetime and pending.lifetime before expandDescendants pauses
          const cancelFiber = yield* runState.cancel(root1.id).pipe(Effect.forkChild)
          yield* Deferred.await(expandEntered).pipe(Effect.timeout("2 seconds"))

          // Shell finishes cleanly during expandDescendants: stamped pending run must NOT be promoted!
          yield* Deferred.succeed(releaseShell, undefined)
          yield* Fiber.join(shFiber).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(pendingFiber).pipe(Effect.timeout("2 seconds"))

          yield* Deferred.succeed(resumeExpand, undefined)
          yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))

          expect(stampedPendingRan).toBe(false)
          expect(stampedPendingInterrupted).toBe(true)
          expect(yield* activity.activeCount(root1.id)).toBe(0)
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(releaseShell, undefined).pipe(
              Effect.andThen(Deferred.succeed(resumeExpand, undefined)),
              Effect.asVoid,
            ),
          ),
        ),
      )

      // Part 2: Independent ShellThenRun pending run without active cancel scan still promotes cleanly
      const runState = yield* SessionRunState.Service
      const root2 = yield* sessions.create({ title: "str-promote-independent" })
      const shell2Started = yield* Deferred.make<void>()
      const releaseShell2 = yield* Deferred.make<void>()
      const indepRan = yield* Deferred.make<boolean>()

      const sh2 = yield* runState
        .startShell(
          root2.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(shell2Started, undefined).pipe(
            Effect.andThen(Deferred.await(releaseShell2)),
            Effect.as(fallbackResult),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(shell2Started).pipe(Effect.timeout("2 seconds"))

      const pending2 = yield* runState
        .ensureRunning(root2.id, Effect.succeed(fallbackResult), Deferred.succeed(indepRan, true).pipe(Effect.as(fallbackResult)))
        .pipe(Effect.forkChild)
      yield* Effect.sleep("10 millis")
      yield* Deferred.succeed(releaseShell2, undefined)

      yield* Fiber.join(sh2).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(pending2).pipe(Effect.timeout("2 seconds"))
      expect(yield* Deferred.await(indepRan).pipe(Effect.timeout("2 seconds"))).toBe(true)
      yield* Effect.sleep("10 millis")
      expect(yield* activity.activeCount(root2.id)).toBe(0)
    }),
  )

  it.instance("interruption finalizer creating a new child session after descendant snapshot is rejected without deadlocking SessionRunState.cancel", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "late-child-deadlock-root" })

      const rootStarted = yield* Deferred.make<void>()
      let lateChildRan = false
      let lateChildInterrupted = false
      let lateChildCreated = false

      const rootFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Deferred.succeed(rootStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                const lateChild = yield* sessions.create({ title: "late-child-during-cancel", parentID: root.id })
                lateChildCreated = true
                yield* runState.ensureRunning(
                  lateChild.id,
                  Effect.sync(() => {
                    lateChildInterrupted = true
                    return fallbackResult
                  }),
                  Effect.sync(() => {
                    lateChildRan = true
                    return fallbackResult
                  }).pipe(Effect.andThen(Effect.never)),
                )
              }).pipe(Effect.ignore),
            ),
            Effect.as(fallbackResult),
          ),
        )
        .pipe(Effect.forkChild)

      yield* Deferred.await(rootStarted).pipe(Effect.timeout("2 seconds"))
      yield* runState.cancel(root.id).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(rootFiber).pipe(Effect.timeout("2 seconds"))

      expect(lateChildCreated).toBe(true)
      expect(lateChildRan).toBe(false)
      expect(lateChildInterrupted).toBe(true)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.instance("nested background-job finalizer creating child and grandchild jobs awaits cancellation cleanly via resolved ancestry without deadlock", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "nested-job-ancestry-root" })

      const rootJobStarted = yield* Deferred.make<void>()
      const childJobStatus = yield* Deferred.make<string>()
      const grandChildJobStatus = yield* Deferred.make<string>()

      yield* jobs.start({
        id: `job_nested_root_${root.id}`,
        type: "shell",
        metadata: { sessionId: root.id },
        run: Deferred.succeed(rootJobStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              const child = yield* sessions.create({ title: "nested-job-child", parentID: root.id })
              const childJob = yield* jobs.start({
                id: `job_nested_child_${child.id}`,
                type: "shell",
                metadata: { sessionId: child.id },
                run: Effect.never.pipe(
                  Effect.onInterrupt(() =>
                    Effect.gen(function* () {
                      const grandChild = yield* sessions.create({
                        title: "nested-job-grandchild",
                        parentID: child.id,
                      })
                      const grandChildJob = yield* jobs.start({
                        id: `job_nested_grandchild_${grandChild.id}`,
                        type: "shell",
                        metadata: { sessionId: grandChild.id },
                        run: Effect.never.pipe(Effect.as("never")),
                      })
                      const waitedGrandChild = yield* jobs.wait({ id: grandChildJob.id })
                      yield* Deferred.succeed(grandChildJobStatus, waitedGrandChild.info?.status ?? "missing")
                    }).pipe(Effect.ignore),
                  ),
                  Effect.as("never"),
                ),
              })
              const waitedChild = yield* jobs.wait({ id: childJob.id })
              yield* Deferred.succeed(childJobStatus, waitedChild.info?.status ?? "missing")
            }).pipe(Effect.ignore),
          ),
          Effect.as("never"),
        ),
      })

      yield* Deferred.await(rootJobStarted).pipe(Effect.timeout("2 seconds"))
      yield* runState.cancel(root.id).pipe(Effect.timeout("2 seconds"))

      expect(yield* Deferred.await(grandChildJobStatus).pipe(Effect.timeout("2 seconds"))).toBe("cancelled")
      expect(yield* Deferred.await(childJobStatus).pipe(Effect.timeout("2 seconds"))).toBe("cancelled")
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.live("unrelated domain or tree cancellation scan does not discard a pending ShellThenRun run queued by a scan-stamped owner", () =>
    Effect.gen(function* () {
      const domainA = Symbol("domain-A-scan")
      const domainB = Symbol("domain-B-shell")
      const scanToken = {}
      const unregister = DrainGuard.registerCancelScan(scanToken, domainA)
      DrainGuard.addCancelScanTarget(scanToken, "ses_domain_a_root")
      const stampedOwner: DrainGuard.DrainOwner = { kind: "delivery" }
      DrainGuard.stampCancelOrigin(stampedOwner, scanToken)

      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const scope = yield* Scope.Scope
            const shellStarted = yield* Deferred.make<void>()
            const releaseShell = yield* Deferred.make<void>()
            let pendingRan = false

            const runnerB = Runner.make<string>(scope, {
              domainToken: domainB,
              ownerSessionID: "ses_domain_b_root",
              onInterrupt: Effect.succeed("interrupted"),
            })

            const shellFiber = yield* runnerB
              .startShell(
                Deferred.succeed(shellStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseShell)),
                  Effect.as("shell-ok"),
                ),
                undefined,
                { targetSessions: ["ses_domain_b_root"] },
              )
              .pipe(Effect.forkChild)
            yield* Deferred.await(shellStarted).pipe(Effect.timeout("2 seconds"))

            // Queue a pending run behind domainB's shell from a domainA scan-stamped owner:
            // finishShell MUST promote and run it rather than discarding it for domainA's scan.
            const pendingFiber = yield* runnerB
              .ensureRunning(
                Effect.sync(() => {
                  pendingRan = true
                  return "pending-ok"
                }),
                { targetSessions: ["ses_domain_b_root"] },
              )
              .pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, stampedOwner), Effect.forkChild)

            yield* Effect.sleep("10 millis")
            yield* Deferred.succeed(releaseShell, undefined)

            expect(yield* Fiber.join(shellFiber).pipe(Effect.timeout("2 seconds"))).toBe("shell-ok")
            expect(yield* Fiber.join(pendingFiber).pipe(Effect.timeout("2 seconds"))).toBe("pending-ok")
            expect(pendingRan).toBe(true)
          }),
        )
      } finally {
        unregister()
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("detached background job started inside pre-handoff withPromptAdmission does not inherit ActivePromptAdmission when cancelling its session", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "bg-job-no-inherit-adm" })

      const cancelTriggered = yield* Deferred.make<void>()
      const admStarted = yield* Deferred.make<void>()
      let admInterrupted = false

      const admFiber = yield* runState
        .withPromptAdmission(
          root.id,
          MessageID.ascending(),
          Effect.gen(function* () {
            yield* jobs.start({
              id: `job_cancel_adm_${root.id}`,
              type: "shell",
              metadata: { sessionId: root.id },
              run: Effect.gen(function* () {
                yield* Deferred.await(admStarted)
                yield* runState.cancel(root.id)
                yield* Deferred.succeed(cancelTriggered, undefined)
                return "done"
              }),
            })
            yield* Deferred.succeed(admStarted, undefined)
            yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  admInterrupted = true
                }),
              ),
            )
          }),
        )
        .pipe(Effect.forkChild)

      const admExit = yield* Fiber.await(admFiber).pipe(Effect.timeout("2 seconds"))
      yield* Deferred.await(cancelTriggered).pipe(Effect.timeout("2 seconds"))
      yield* jobs.wait({ id: `job_cancel_adm_${root.id}` }).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("10 millis")
      expect(admInterrupted).toBe(true)
      expect(Exit.isFailure(admExit) && Cause.hasInterruptsOnly(admExit.cause)).toBe(true)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(yield* runState.diagnostics()).toEqual({
        activeCancelScanCount: 0,
        activeCancelOwnerCount: 0,
        activeAdmissionCount: 0,
      })
    }),
  )

  it.live("nested withPromptAdmission across independent DB domains sharing a sessionID does not adopt foreign ActivePromptAdmission", () =>
    Effect.gen(function* () {
      const makeDomainLayer = () =>
        LayerNode.compile(
          LayerNode.group([
            SessionTreeActivity.node,
            SessionStatus.node,
            BackgroundJob.node,
            SessionRunState.node,
            Session.node,
            SessionProjector.node,
            EventV2Bridge.node,
            Database.node,
            SessionTreeActivity.drainBarrierNode,
          ]),
          [[Database.node, Database.layerFromPath(":memory:")]],
        )
      const rtA = ManagedRuntime.make(makeDomainLayer())
      const rtB = ManagedRuntime.make(makeDomainLayer())
      try {
        const dirA = `/tmp/cross-domain-adm-a-${Date.now()}`
        const dirB = `/tmp/cross-domain-adm-b-${Date.now()}`
        const ctxA = {
          directory: dirA,
          worktree: dirA,
          project: { id: "global", worktree: dirA, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]
        const ctxB = {
          directory: dirB,
          worktree: dirB,
          project: { id: "global", worktree: dirB, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]

        const runStateA = yield* Effect.promise(() => rtA.runPromise(SessionRunState.Service))
        const activityA = yield* Effect.promise(() => rtA.runPromise(SessionTreeActivity.Service))
        const runStateB = yield* Effect.promise(() => rtB.runPromise(SessionRunState.Service))
        const activityB = yield* Effect.promise(() => rtB.runPromise(SessionTreeActivity.Service))
        const sharedID = SessionID.make("ses_shared_cross_domain")

        let observedActiveA = -1
        let observedActiveB = -1
        yield* runStateA
          .withPromptAdmission(
            sharedID,
            MessageID.ascending(),
            Effect.gen(function* () {
              observedActiveA = yield* activityA.activeCount(sharedID)
              yield* runStateB
                .withPromptAdmission(
                  sharedID,
                  MessageID.ascending(),
                  Effect.gen(function* () {
                    observedActiveB = yield* activityB.activeCount(sharedID)
                  }),
                )
                .pipe(Effect.provideService(InstanceRef, ctxB))
            }),
          )
          .pipe(Effect.provideService(InstanceRef, ctxA))

        expect(observedActiveA).toBe(1)
        expect(observedActiveB).toBe(1)
        expect(yield* activityA.activeCount(sharedID)).toBe(0)
        expect(yield* activityB.activeCount(sharedID)).toBe(0)
      } finally {
        yield* Effect.promise(() => rtB.dispose())
        yield* Effect.promise(() => rtA.dispose())
      }
    }),
  )

  it.instance("concurrent first ensureRunning calls for the same session share a single runner and drain cleanly on disposal", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "concurrent-first-runner" })

      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let runs = 0

      const work = Effect.gen(function* () {
        runs += 1
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
        return fallbackResult
      })

      const f1 = yield* runState.ensureRunning(root.id, Effect.succeed(fallbackResult), work).pipe(Effect.forkChild)
      const f2 = yield* runState.ensureRunning(root.id, Effect.succeed(fallbackResult), work).pipe(Effect.forkChild)

      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("15 millis")
      expect(runs).toBe(1)
      expect(yield* activity.activeCount(root.id)).toBe(1)

      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(f1).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(f2).pipe(Effect.timeout("2 seconds"))
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("beginPersistence detached writer clears ActivePromptAdmission so nested same-session admission acquires its own lease", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "persist-writer-no-adopt" })

      let nestedActiveCount = -1
      yield* runState.withPromptAdmission(
        root.id,
        MessageID.ascending(),
        runState.beginPersistence(root.id, () =>
          runState.withPromptAdmission(
            root.id,
            MessageID.ascending(),
            Effect.gen(function* () {
              nestedActiveCount = yield* activity.activeCount(root.id)
            }),
          ),
        ),
      )

      expect(nestedActiveCount).toBe(2)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("admission entry.done and pendingExternalDrains complete strictly after activity lease release", () =>
    Effect.gen(function* () {
      const layer = LayerNode.compile(
        LayerNode.group([
          SessionTreeActivity.node,
          SessionStatus.node,
          BackgroundJob.node,
          SessionRunState.node,
          Session.node,
          SessionProjector.node,
          EventV2Bridge.node,
          Database.node,
          SessionTreeActivity.drainBarrierNode,
        ]),
        [[Database.node, Database.layerFromPath(":memory:")]],
      )
      const rt = ManagedRuntime.make(layer)
      try {
        const dir = `/tmp/adm-lease-before-done-${Date.now()}`
        const ctx = {
          directory: dir,
          worktree: dir,
          project: { id: "global", worktree: dir, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]

        const runState = yield* Effect.promise(() => rt.runPromise(SessionRunState.Service))
        const activity = yield* Effect.promise(() => rt.runPromise(SessionTreeActivity.Service))
        const sid = SessionID.make("ses_adm_lease_before_done")

        const disposed = yield* Deferred.make<void>()
        const releaseAdm = yield* Deferred.make<void>()
        const admFiber = yield* runState
          .withPromptAdmission(
            sid,
            MessageID.ascending(),
            Effect.uninterruptible(
              Effect.gen(function* () {
                // Disposing own directory from inside admission triggers cycle -> registers (entry, entry.done)
                yield* Effect.promise(() => InstanceRegistry.disposeInstance(dir))
                yield* Deferred.succeed(disposed, undefined)
                yield* Deferred.await(releaseAdm)
              }),
            ),
          )
          .pipe(Effect.provideService(InstanceRef, ctx), Effect.forkChild)

        yield* Deferred.await(disposed).pipe(Effect.timeout("2 seconds"))
        expect(activity.diagnostics().pendingExternalDrainCount).toBeGreaterThanOrEqual(1)

        // Independent non-cyclic awaitAllDrains() must observe activeCount === 0 immediately upon waking!
        let activeOnShutdownReturn = -1
        const shutdownFiber = yield* activity
          .awaitAllDrains()
          .pipe(
            Effect.andThen(
              Effect.gen(function* () {
                activeOnShutdownReturn = yield* activity.activeCount(sid)
              }),
            ),
            Effect.forkChild,
          )

        yield* Effect.sleep("20 millis")
        expect(activeOnShutdownReturn).toBe(-1)

        yield* Deferred.succeed(releaseAdm, undefined)
        yield* Fiber.await(admFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.join(shutdownFiber).pipe(Effect.timeout("2 seconds"))
        expect(activeOnShutdownReturn).toBe(0)
        expect(activity.diagnostics().pendingExternalDrainCount).toBe(0)
        expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
      } finally {
        yield* Effect.promise(() => rt.dispose())
      }
    }),
  )

  it.instance("delayed admission interrupt revalidates eligibility so a replacement admission on the same fiber is not interrupted", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "delayed-adm-interrupt-guard" })

      const firstEntered = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      let secondCompleted = false

      const sameFiber = yield* Effect.gen(function* () {
        // First admission exits uninterruptibly right when cancel schedules interruptSafelyAsync on this fiber,
        // then this exact fiber immediately runs a replacement admission before the scheduled callback executes.
        yield* runState.withPromptAdmission(
          root.id,
          MessageID.ascending(),
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Deferred.succeed(firstEntered, undefined)
              yield* Deferred.await(releaseFirst)
            }),
          ),
        )
        yield* runState.withPromptAdmission(
          root.id,
          MessageID.ascending(),
          Effect.gen(function* () {
            yield* Effect.yieldNow
            yield* Effect.sleep("15 millis")
            secondCompleted = true
          }),
        )
      }).pipe(Effect.forkChild)

      yield* Deferred.await(firstEntered).pipe(Effect.timeout("2 seconds"))
      const cancelFiber = yield* runState.cancel(root.id).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseFirst, undefined)

      yield* Fiber.join(cancelFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(sameFiber).pipe(Effect.timeout("2 seconds"))
      expect(secondCompleted).toBe(true)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("instance disposal retains runner domain ownership through uninterruptible shell teardown blocking concurrent second-instance overlap", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "disposal-retains-runner-ownership" })

      const dirA = `/tmp/disp-runner-owner-a-${Date.now()}`
      const dirB = `/tmp/disp-runner-owner-b-${Date.now()}`
      const ctxA = {
        directory: dirA,
        worktree: dirA,
        project: { id: "global", worktree: dirA, time: { created: 0, updated: 0 }, sandboxes: [] },
      } as unknown as Parameters<typeof InstanceRef.of>[0]
      const ctxB = {
        directory: dirB,
        worktree: dirB,
        project: { id: "global", worktree: dirB, time: { created: 0, updated: 0 }, sandboxes: [] },
      } as unknown as Parameters<typeof InstanceRef.of>[0]

      const shellEntered = yield* Deferred.make<void>()
      const releaseShell = yield* Deferred.make<void>()
      let shellDone = false
      let secondStartedWhileShellLive = false
      let secondRan = false

      const shellFiber = yield* runState
        .startShell(
          root.id,
          Effect.succeed(fallbackResult),
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Deferred.succeed(shellEntered, undefined)
              yield* Deferred.await(releaseShell)
              shellDone = true
              return fallbackResult
            }),
          ),
        )
        .pipe(Effect.provideService(InstanceRef, ctxA), Effect.forkChild)

      yield* Deferred.await(shellEntered).pipe(Effect.timeout("2 seconds"))

      // Start disposing Instance A while shell is still executing uninterruptible cleanup
      const disposeFiber = yield* Effect.promise(() => InstanceRegistry.disposeInstance(dirA)).pipe(Effect.forkChild)
      yield* Effect.sleep("15 millis")

      // Instance B sharing the DB domain tries to run on the same session: must wait for A's shell
      // to physically settle rather than acquiring the slot concurrently while A's shell is still live.
      const secondFiber = yield* runState
        .ensureRunning(
          root.id,
          Effect.succeed(fallbackResult),
          Effect.sync(() => {
            if (!shellDone) secondStartedWhileShellLive = true
            secondRan = true
            return fallbackResult
          }),
        )
        .pipe(Effect.provideService(InstanceRef, ctxB), Effect.forkChild)

      yield* Effect.sleep("20 millis")
      expect(shellDone).toBe(false)
      expect(secondRan).toBe(false)

      yield* Deferred.succeed(releaseShell, undefined)
      yield* Fiber.await(shellFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(disposeFiber).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.join(secondFiber).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sleep("15 millis")

      expect(shellDone).toBe(true)
      expect(secondStartedWhileShellLive).toBe(false)
      expect(secondRan).toBe(true)
      expect(yield* activity.activeCount(root.id)).toBe(0)
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.instance("Runner releaseAcquiring notifies onSettledEmpty and drainLive waits for acquiringGate across cooperative yields during disposal", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const runState = yield* SessionRunState.Service
      const activity = yield* SessionTreeActivity.Service
      const root = yield* sessions.create({ title: "max-ops-yield-disposal-runner" })

      // Deterministically exercise yields between SynchronizedRef.modifyEffect and outer Effect.ensuring
      // across both ensureRunning and startShell while disposing the directory concurrently.
      for (const mode of ["run", "shell"] as const) {
        for (const maxOps of [56, 58, 60, 62, 64]) {
          const dir = `/tmp/max-ops-yield-${mode}-${maxOps}-${Date.now()}`
          const ctx = {
            directory: dir,
            worktree: dir,
            project: { id: "global", worktree: dir, time: { created: 0, updated: 0 }, sandboxes: [] },
          } as unknown as Parameters<typeof InstanceRef.of>[0]

          const opFiber = yield* (
            mode === "run"
              ? runState.ensureRunning(root.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult))
              : runState.startShell(root.id, Effect.succeed(fallbackResult), Effect.succeed(fallbackResult))
          ).pipe(
            Effect.provideService(InstanceRef, ctx),
            Effect.provideService(Scheduler.MaxOpsBeforeYield, maxOps),
            Effect.forkChild,
          )
          const disposeFiber = yield* Effect.promise(() => InstanceRegistry.disposeInstance(dir)).pipe(Effect.forkChild)
          yield* Fiber.await(opFiber).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.join(disposeFiber).pipe(Effect.timeout("2 seconds"))
          yield* Effect.sleep("5 millis")
          expect(yield* activity.activeCount(root.id)).toBe(0)
          expect(yield* runState.assertNotBusy(root.id).pipe(Effect.exit).pipe(Effect.map(Exit.isSuccess))).toBe(true)
        }
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("retiring runtime retains domain runner index and background job registry discoverability through physical teardown across shared DB", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "fcode-shared-retire-")))
      const dbPath = path.join(tmpDir, "shared.db")
      const makeSharedLayer = () =>
        LayerNode.compile(
          LayerNode.group([
            SessionTreeActivity.node,
            SessionStatus.node,
            BackgroundJob.node,
            SessionRunState.node,
            Session.node,
            SessionProjector.node,
            EventV2Bridge.node,
            Database.node,
            SessionTreeActivity.drainBarrierNode,
          ]),
          [[Database.node, Database.layerFromPath(dbPath)]],
        )
      const rt1 = ManagedRuntime.make(makeSharedLayer())
      const rt2 = ManagedRuntime.make(makeSharedLayer())
      const releaseJob = yield* Deferred.make<void>()
      const releaseShell = yield* Deferred.make<void>()
      try {
        const dir1 = path.join(tmpDir, "d1")
        const dir2 = path.join(tmpDir, "d2")
        const ctx1 = {
          directory: dir1,
          worktree: dir1,
          project: { id: "global", worktree: dir1, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]
        const ctx2 = {
          directory: dir2,
          worktree: dir2,
          project: { id: "global", worktree: dir2, time: { created: 0, updated: 0 }, sandboxes: [] },
        } as unknown as Parameters<typeof InstanceRef.of>[0]

        const runState1 = yield* Effect.promise(() => rt1.runPromise(SessionRunState.Service))
        const bg1 = yield* Effect.promise(() => rt1.runPromise(BackgroundJob.Service))
        const runState2 = yield* Effect.promise(() => rt2.runPromise(SessionRunState.Service))
        const bg2 = yield* Effect.promise(() => rt2.runPromise(BackgroundJob.Service))

        const rootID = SessionID.make("ses_shared_retire_root")

        const jobEntered = yield* Deferred.make<void>()
        let jobDone = false
        yield* bg1
          .start({
            id: `job_retire_vis_${rootID}`,
            type: "shell",
            metadata: { sessionId: rootID },
            run: Effect.uninterruptible(
              Effect.gen(function* () {
                yield* Deferred.succeed(jobEntered, undefined)
                yield* Deferred.await(releaseJob)
                jobDone = true
                return "job-done"
              }),
            ),
          })
          .pipe(Effect.provideService(InstanceRef, ctx1))
        yield* Deferred.await(jobEntered).pipe(Effect.timeout("2 seconds"))

        const shellEntered = yield* Deferred.make<void>()
        let shellDone = false
        const shellFiber = yield* runState1
          .startShell(
            rootID,
            Effect.succeed(fallbackResult),
            Effect.uninterruptible(
              Effect.gen(function* () {
                yield* Deferred.succeed(shellEntered, undefined)
                yield* Deferred.await(releaseShell)
                shellDone = true
                return fallbackResult
              }),
            ),
          )
          .pipe(Effect.provideService(InstanceRef, ctx1), Effect.forkChild)
        yield* Deferred.await(shellEntered).pipe(Effect.timeout("2 seconds"))

        // Dispose dir1 while both the background job and shell are blocked in uninterruptible teardown
        const dispose1 = yield* Effect.promise(() => InstanceRegistry.disposeInstance(dir1)).pipe(Effect.forkChild)
        yield* Effect.sleep("15 millis")

        // From rt2 on dir2: retiring bg1 job must still be discoverable in listAll() and cancelMatching()
        const visibleJobs = yield* bg2.listAll().pipe(Effect.provideService(InstanceRef, ctx2))
        expect(visibleJobs.some((j) => j.id === `job_retire_vis_${rootID}`)).toBe(true)

        // From rt2 on dir2: ensureRunning on rootID must wait for rt1's retiring shell rather than overlapping
        let rt2Overlapped = false
        let rt2Ran = false
        const rt2Fiber = yield* runState2
          .ensureRunning(
            rootID,
            Effect.succeed(fallbackResult),
            Effect.sync(() => {
              if (!shellDone) rt2Overlapped = true
              rt2Ran = true
              return fallbackResult
            }),
          )
          .pipe(Effect.provideService(InstanceRef, ctx2), Effect.forkChild)

        yield* Effect.sleep("20 millis")
        expect(shellDone).toBe(false)
        expect(rt2Ran).toBe(false)

        yield* Deferred.succeed(releaseShell, undefined)
        yield* Deferred.succeed(releaseJob, undefined)
        yield* Fiber.await(shellFiber).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.join(dispose1).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.join(rt2Fiber).pipe(Effect.timeout("2 seconds"))

        expect(jobDone).toBe(true)
        expect(shellDone).toBe(true)
        expect(rt2Overlapped).toBe(false)
        expect(rt2Ran).toBe(true)
      } finally {
        yield* Deferred.succeed(releaseShell, undefined).pipe(Effect.ignore)
        yield* Deferred.succeed(releaseJob, undefined).pipe(Effect.ignore)
        yield* Effect.promise(() => rt2.dispose())
        yield* Effect.promise(() => rt1.dispose())
        yield* Effect.promise(() => fs.rm(tmpDir, { recursive: true, force: true }))
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )

  it.live("overlapping Runner acquisitions under cooperative yield preserve acquiringEntries gates, avoid stale hook-cancel mutations, and forward cyclic acquiring drains via onPendingDrain", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make("parallel")
      try {
        // 1) Overlapping acquisitions under Scheduler.MaxOpsBeforeYield: drainLive must wait for ALL
        // acquiring entries and must not leave stale acquiringLifetime exposed to InRunnerHook cancelMatching.
        const maxOpsSweep = [56, 58, 60, 62, 64]
        for (const maxOps of maxOpsSweep) {
          let settledCount = 0
          const runner = Runner.make<string, never>(scope, {
            ownerSessionID: `ses_overlap_${maxOps}`,
            onSettledEmpty: () => {
              settledCount += 1
            },
          })

          const f1 = yield* runner
            .ensureRunning(Effect.succeed("first"))
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, maxOps), Effect.forkChild)
          const f2 = yield* runner
            .ensureRunning(Effect.succeed("second"))
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, maxOps), Effect.forkChild)

          yield* Effect.yieldNow
          runner.markDisposing()
          yield* runner.drainLive.pipe(Effect.timeout("2 seconds"))
          expect(runner.hasLiveWork).toBe(false)
          expect(runner.busy).toBe(false)

          const hookRes = yield* DrainGuard.withRunnerHook(runner.cancelMatching(() => true))
          expect(hookRes).toEqual({ tag: "Idle", progressed: false })

          yield* Fiber.await(f1).pipe(Effect.timeout("2 seconds"))
          yield* Fiber.await(f2).pipe(Effect.timeout("2 seconds"))
          expect(settledCount).toBeGreaterThanOrEqual(1)
        }

        // 2) Hook-initiated drainLive while acquiring > 0 must forward unresolved acquiring gate via onPendingDrain
        const pendingDones: Array<Deferred.Deferred<void>> = []
        let untrackedCount = 0
        const onBusyEntered = yield* Deferred.make<void>()
        const releaseOnBusy = yield* Deferred.make<void>()
        const runner = Runner.make<string, never>(scope, {
          ownerSessionID: "ses_cyclic_acq",
          onBusy: Effect.gen(function* () {
            yield* Deferred.succeed(onBusyEntered, undefined)
            yield* Deferred.await(releaseOnBusy)
          }),
          onPendingDrain: (_owner, done) => {
            pendingDones.push(done)
            return () => {
              untrackedCount += 1
            }
          },
        })

        const acqFiber = yield* runner.ensureRunning(Effect.succeed("ok")).pipe(Effect.forkChild)
        yield* Deferred.await(onBusyEntered).pipe(Effect.timeout("2 seconds"))

        // Invoke drainLive inside InRunnerHook -> must hit onCycle and register entry.gate via onPendingDrain
        yield* DrainGuard.withRunnerHook(runner.drainLive).pipe(Effect.timeout("2 seconds"))
        expect(pendingDones.length).toBeGreaterThanOrEqual(1)
        expect(pendingDones.some((d) => !Deferred.isDoneUnsafe(d))).toBe(true)

        yield* Deferred.succeed(releaseOnBusy, undefined)
        yield* Fiber.await(acqFiber).pipe(Effect.timeout("2 seconds"))
        for (const d of pendingDones) {
          yield* Deferred.await(d).pipe(Effect.timeout("2 seconds"))
          expect(Deferred.isDoneUnsafe(d)).toBe(true)
        }
        expect(untrackedCount).toBe(pendingDones.length)
        expect(runner.hasLiveWork).toBe(false)
      } finally {
        yield* Scope.close(scope, Exit.void)
      }
      expect(DrainGuard.diagnostics().waitingEdgeCount).toBe(0)
    }),
  )
})
