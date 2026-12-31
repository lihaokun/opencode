import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { EventV2 } from "@opencode-ai/core/event"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { BackgroundJob } from "@/background/job"
import { CanonicalDirectoryRef, InstanceRef, WorkspaceExplicitRef, WorkspaceRef } from "@/effect/instance-ref"
import type { InstanceContext } from "@/project/instance-context"
import { normalizeDirectory } from "@/effect/instance-registry"
import { InstanceState } from "@/effect/instance-state"
import { Runner, RUNNER_INFRASTRUCTURE_ERROR_REF } from "@/effect/runner"
import { EventV2Bridge } from "@/event-v2-bridge"
import { cancelBackgroundJobsPass } from "@/tool/shell/tasks"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Latch, Layer, Option, Scope } from "effect"
import { Session } from "./session"
import { MessageID, SessionID } from "./schema"
import { SessionStatus } from "./status"
import { SessionTreeActivity } from "./tree-activity"

const MAX_CANCEL_PASSES = 10_000

type DeliveryEntry = DrainGuard.DrainOwner & {
  readonly kind: "delivery"
  readonly targetSessionID: SessionID
  readonly ownerSessionID: SessionID
  readonly creatorSessionID?: string
  readonly originJobToken?: object
  readonly cancelOriginTokens?: ReadonlySet<object>
  readonly derivedFromCancel: boolean
  readonly done: Deferred.Deferred<void>
  fiber?: Fiber.Fiber<unknown, unknown>
  revokeWork?: (opts?: DrainGuard.RevokeOptions) => void
  cancelRequested: boolean
  disposing: boolean
  untrackPending?: () => void
}

type AdmissionEntry = DrainGuard.DrainOwner & {
  readonly kind: "admission"
  readonly domainToken: string | symbol
  readonly sessionID: SessionID
  readonly ancestors: ReadonlyArray<SessionID>
  readonly ownerSessionID: SessionID
  readonly creatorSessionID?: string
  readonly originJobToken?: object
  readonly cancelOriginTokens?: ReadonlySet<object>
  readonly done: Deferred.Deferred<void>
  fiber?: Fiber.Fiber<unknown, unknown>
  cancelled: boolean
  disposedByInstance: boolean
  persisting: boolean
  handedOff: boolean
  handedOffForeign: boolean
  finished: boolean
  untrackPending?: () => void
}

const ActivePromptAdmission = Context.Reference<AdmissionEntry | undefined>("@opencode/ActivePromptAdmission", {
  defaultValue: () => undefined,
})
DrainGuard.clearContextKeyInDetached(ActivePromptAdmission.key)

type Data = {
  readonly directory: string
  readonly workScope: Scope.Closeable
  readonly runners: Map<SessionID, Runner.Runner<SessionV1.WithParts>>
  readonly deliveries: Set<DeliveryEntry>
  readonly admissions: Set<AdmissionEntry>
  disposing: boolean
}

type DomainRunIndex = {
  refs: number
  readonly activeRunnersBySession: Map<SessionID, Set<Runner.Runner<SessionV1.WithParts>>>
  readonly busyRunnerBySession: Map<SessionID, Runner.Runner<SessionV1.WithParts>>
  readonly activeDeliveriesBySession: Map<SessionID, Set<DeliveryEntry>>
  readonly activeAdmissionsBySession: Map<SessionID, Set<AdmissionEntry>>
  readonly activeCancelScans: Map<string, number>
  readonly activeCancelOwners: Map<string, number>
  readonly activeCancelScanTokensByOwner: Map<string, Set<object>>
}

const domainRunIndexes = new Map<string | symbol, DomainRunIndex>()

function getOrCreateDomainRunIndex(token: string | symbol): DomainRunIndex {
  const existing = domainRunIndexes.get(token)
  if (existing !== undefined) return existing
  const created: DomainRunIndex = {
    refs: 0,
    activeRunnersBySession: new Map(),
    busyRunnerBySession: new Map(),
    activeDeliveriesBySession: new Map(),
    activeAdmissionsBySession: new Map(),
    activeCancelScans: new Map(),
    activeCancelOwners: new Map(),
    activeCancelScanTokensByOwner: new Map(),
  }
  domainRunIndexes.set(token, created)
  return created
}

export function diagnostics(): Effect.Effect<{
  readonly activeCancelScanCount: number
  readonly activeCancelOwnerCount: number
  readonly activeAdmissionCount: number
}> {
  return Effect.sync(() => {
    let activeCancelScanCount = 0
    let activeCancelOwnerCount = 0
    let activeAdmissionCount = 0
    for (const idx of domainRunIndexes.values()) {
      for (const n of idx.activeCancelScans.values()) activeCancelScanCount += n
      for (const n of idx.activeCancelOwners.values()) activeCancelOwnerCount += n
      for (const s of idx.activeAdmissionsBySession.values()) activeAdmissionCount += s.size
    }
    return { activeCancelScanCount, activeCancelOwnerCount, activeAdmissionCount }
  })
}

export function toLocation(ctx: InstanceContext | undefined, ws: WorkspaceV2.ID | undefined): Location.Info | undefined {
  if (!ctx) return undefined
  return new Location.Info({
    directory: AbsolutePath.make(ctx.directory),
    ...(ws ? { workspaceID: ws } : {}),
    project: {
      id: Project.ID.make(ctx.project.id),
      directory: AbsolutePath.make(ctx.worktree),
    },
  })
}

export function toTargetLocation(target: Session.Info, here: InstanceContext): Location.Info {
  const effectiveWs = Flag.OPENCODE_WORKSPACE_ID ? WorkspaceV2.ID.make(Flag.OPENCODE_WORKSPACE_ID) : target.workspaceID
  return new Location.Info({
    directory: AbsolutePath.make(target.directory),
    ...(effectiveWs ? { workspaceID: effectiveWs } : {}),
    project: {
      id: Project.ID.make(target.projectID),
      directory: AbsolutePath.make(target.directory === here.directory ? here.worktree : target.directory),
    },
  })
}

function addToIndex<K, V>(index: Map<K, Set<V>>, key: K, value: V): void {
  let set = index.get(key)
  if (!set) {
    set = new Set()
    index.set(key, set)
  }
  set.add(value)
}

function removeFromIndex<K, V>(index: Map<K, Set<V>>, key: K, value: V): void {
  const set = index.get(key)
  if (!set) return
  set.delete(value)
  if (set.size === 0) index.delete(key)
}

const STATE_TAG_RANK: Record<Runner.StateTag, number> = {
  Idle: 0,
  Shell: 1,
  Running: 2,
  ShellThenRun: 3,
}

function reduceStateTags(tags: ReadonlyArray<Runner.StateTag>): Runner.StateTag {
  let best: Runner.StateTag = "Idle"
  for (const tag of tags) {
    if (STATE_TAG_RANK[tag] > STATE_TAG_RANK[best]) best = tag
  }
  return best
}

export interface Interface {
  readonly assertNotBusy: (sessionID: SessionID) => Effect.Effect<void, Session.BusyError>
  readonly cancel: (sessionID: SessionID) => Effect.Effect<Runner.StateTag>
  readonly ensureRunning: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
    shouldReArm?: Effect.Effect<boolean>,
  ) => Effect.Effect<SessionV1.WithParts>
  readonly startShell: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
    ready?: Latch.Latch,
    shouldReArm?: Effect.Effect<boolean>,
  ) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
  readonly withPromptAdmission: <A, E>(
    sessionID: SessionID,
    messageID: MessageID | undefined,
    work: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>
  readonly trackDelivery: (
    targetSessionID: SessionID,
    work: Effect.Effect<void, unknown>,
    targetLocation?: Location.Info,
  ) => Effect.Effect<void>
  readonly isAdmissionCancelled: (sessionID: SessionID) => Effect.Effect<boolean>
  readonly getAdmissionCancelCheck: (sessionID: SessionID) => Effect.Effect<() => boolean>
  readonly beginPersistence: <A, E>(sessionID: SessionID, persist: () => Effect.Effect<A, E>) => Effect.Effect<A, E>
  readonly isCancellingSession: (sessionID: string) => boolean
  readonly diagnostics: () => Effect.Effect<{
    readonly activeCancelScanCount: number
    readonly activeCancelOwnerCount: number
    readonly activeAdmissionCount: number
  }>
}

function retireDomainRunIndexIfUnused(token: string | symbol, idx: DomainRunIndex): void {
  if (
    idx.refs <= 0 &&
    idx.activeRunnersBySession.size === 0 &&
    idx.busyRunnerBySession.size === 0 &&
    idx.activeDeliveriesBySession.size === 0 &&
    idx.activeAdmissionsBySession.size === 0 &&
    idx.activeCancelScans.size === 0 &&
    idx.activeCancelOwners.size === 0 &&
    idx.activeCancelScanTokensByOwner.size === 0 &&
    domainRunIndexes.get(token) === idx
  ) {
    domainRunIndexes.delete(token)
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunState") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const activity = yield* SessionTreeActivity.Service
    const events = yield* EventV2Bridge.Service

    const gen = yield* activity.beginGeneration("run-state")
    const domainToken = EventV2.domainTokenOf(events)
    const domainIndex = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const idx = getOrCreateDomainRunIndex(domainToken)
        idx.refs += 1
        return idx
      }),
      (idx) =>
        Effect.sync(() => {
          idx.refs -= 1
          retireDomainRunIndexIfUnused(domainToken, idx)
        }),
    ).pipe(Scope.provide(gen.scope))

    const captureContextServices = Effect.fnUntraced(function* () {
      const ctx = yield* InstanceRef
      const ws = yield* WorkspaceRef
      const wsExplicit = yield* WorkspaceExplicitRef
      const canon = yield* CanonicalDirectoryRef
      return [
        [InstanceRef.key, ctx],
        [WorkspaceRef.key, ws],
        [WorkspaceExplicitRef.key, wsExplicit],
        [CanonicalDirectoryRef.key, canon],
      ] as ReadonlyArray<readonly [string, unknown]>
    })

    const publishInfraError = (
      sessionID: SessionID,
      cause: Cause.Cause<unknown>,
      location?: Location.Info,
    ): Effect.Effect<void> =>
      Effect.sync(() => {
        events.publishSync(
          SessionV1.Event.Error,
          {
            sessionID,
            error: new NamedError.Unknown({
              message: Runner.safeCausePretty(cause),
              ref: RUNNER_INFRASTRUCTURE_ERROR_REF,
            }).toObject(),
          },
          location ? { location } : undefined,
        )
      })

    const drainDelivery = (
      entry: DeliveryEntry,
      callerFiber?: Fiber.Fiber<unknown, unknown>,
      markCancel = true,
      onDeferredSelfClose?: (token: object, close: () => Effect.Effect<void>) => void,
    ): Effect.Effect<boolean> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const selfFiber = yield* Effect.fiber
          // Never revoke or interrupt the fiber currently executing cancel (e.g. a deferred
          // persistence listener or self-cancelling S3 delivery calling cancel on its own session),
          // even when drainDelivery runs inside a parallel Effect.forEach worker fiber.
          // Defer its physical interruption + settlement so cancellation ownership stays held
          // through termination and a provenance-filtered follow-up drain catches any finalizer work.
          if (entry.fiber !== undefined && (entry.fiber === selfFiber || entry.fiber === callerFiber)) {
            if (markCancel) entry.cancelRequested = true
            if (onDeferredSelfClose !== undefined && !Deferred.isDoneUnsafe(entry.done)) {
              onDeferredSelfClose(entry, () =>
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    entry.revokeWork?.()
                    if (entry.fiber !== undefined) yield* DrainGuard.interruptSafely(entry.fiber)
                    yield* Deferred.await(entry.done)
                  }),
                ),
              )
            }
            return false
          }
          if (markCancel) entry.cancelRequested = true
          entry.revokeWork?.()
          if (Deferred.isDoneUnsafe(entry.done)) return true
          const res = yield* DrainGuard.runDrain(entry, {
            drain: Effect.gen(function* () {
              if (entry.fiber !== undefined) yield* DrainGuard.interruptSafely(entry.fiber)
              yield* Deferred.await(entry.done)
            }),
            onCycle: Effect.sync(() => {
              if (entry.fiber !== undefined) DrainGuard.interruptSafelyAsync(entry.fiber)
            }),
          })
          if (!res.drained && onDeferredSelfClose !== undefined && !Deferred.isDoneUnsafe(entry.done)) {
            onDeferredSelfClose(entry, () => Deferred.await(entry.done))
          }
          return res.drained
        }),
      )

    const interruptAdmissionSafely = (adm: AdmissionEntry, allowForeignHandedOff = false): void => {
      const fiber = adm.fiber
      if (fiber === undefined) return
      const eligible = (): boolean =>
        !adm.finished &&
        adm.fiber === fiber &&
        !adm.persisting &&
        (!adm.handedOff || (allowForeignHandedOff && adm.handedOffForeign))
      if (!eligible()) return
      DrainGuard.interruptSafelyAsync(fiber, undefined, eligible)
    }

    const state = yield* InstanceState.makeSync<Data>(
      (ctx, entryScope) =>
        Effect.gen(function* () {
          const workScope = yield* Scope.make("parallel")
          const data: Data = {
            directory: normalizeDirectory(ctx.directory),
            workScope,
            runners: new Map(),
            deliveries: new Set(),
            admissions: new Set(),
            disposing: false,
          }

          yield* Scope.addFinalizer(
            entryScope,
            Effect.uninterruptible(
              Effect.gen(function* () {
                data.disposing = true
                for (const adm of data.admissions) {
                  adm.disposedByInstance = true
                  adm.cancelled = true
                  // Interrupt pre-handoff admissions AND foreign-runner joins on admitting-instance
                  // disposal (leaving the foreign runner untouched) so disposal never hangs waiting
                  // on another instance's runner; recheck eligibility inside the scheduled callback.
                  interruptAdmissionSafely(adm, true)
                }
                for (const del of data.deliveries) {
                  del.disposing = true
                  del.revokeWork?.()
                }
                const runners = [...data.runners.entries()]
                data.runners.clear()
                // Mark runners retiring BEFORE teardown while retaining domain ownership until
                // live lifetimes physically settle so other instances and concurrent cancels see them.
                for (const [, r] of runners) r.markDisposing()
                yield* Scope.close(workScope, Exit.void).pipe(
                  Effect.provideService(DrainGuard.CallerInInterruptCleanup, true),
                  Effect.catchCause(() => Effect.void),
                )
                yield* Effect.forEach(runners, ([, r]) => r.drainLive, { concurrency: "unbounded", discard: true })
                for (const [sid, r] of runners) {
                  if (!r.hasLiveWork) {
                    removeFromIndex(domainIndex.activeRunnersBySession, sid, r)
                    if (domainIndex.busyRunnerBySession.get(sid) === r) domainIndex.busyRunnerBySession.delete(sid)
                  }
                }
                retireDomainRunIndexIfUnused(domainToken, domainIndex)
                const notifyPendingEntry = (
                  entry: DrainGuard.DrainOwner & {
                    readonly done: Deferred.Deferred<void>
                    untrackPending?: () => void
                  },
                ): void => {
                  if (Deferred.isDoneUnsafe(entry.done) || entry.untrackPending !== undefined) return
                  const untrack = gen.trackPendingDrain(entry, entry.done)
                  if (Deferred.isDoneUnsafe(entry.done)) {
                    untrack()
                    return
                  }
                  entry.untrackPending = untrack
                }
                const disposalFiber = yield* Effect.fiber
                const deliveries = [...data.deliveries]
                yield* Effect.forEach(
                  deliveries,
                  (d) =>
                    drainDelivery(d, disposalFiber, false).pipe(
                      Effect.tap((drained) =>
                        !drained ? Effect.sync(() => notifyPendingEntry(d)) : Effect.void,
                      ),
                      Effect.asVoid,
                    ),
                  {
                    concurrency: "unbounded",
                    discard: true,
                  },
                )
                const admissions = [...data.admissions]
                yield* Effect.forEach(
                  admissions,
                  (adm) =>
                    DrainGuard.runDrain(adm, {
                      drain: Deferred.await(adm.done),
                      onCycle: Effect.sync(() => {
                        notifyPendingEntry(adm)
                      }),
                    }).pipe(Effect.asVoid),
                  { concurrency: "unbounded", discard: true },
                )
              }),
            ),
          )
          return data
        }),
      {
        startDrain: gen.startDrain,
        onPendingDrain: gen.trackPendingDrain,
      },
    ).pipe(Scope.provide(gen.scope))

    const isCancellingSession: Interface["isCancellingSession"] = (sessionID) =>
      (domainIndex.activeCancelOwners.get(sessionID) ?? 0) > 0

    const hasActiveScanOriginForMeta = (
      sessionID: SessionID,
      ownerToken: object | undefined,
      inherited: ReadonlySet<object> | undefined,
    ): boolean => {
      const scanTokens = domainIndex.activeCancelScanTokensByOwner.get(sessionID)
      if (scanTokens === undefined) return false
      for (const scanToken of scanTokens) {
        if (DrainGuard.hasCancelOrigin(ownerToken, inherited, scanToken)) return true
      }
      return false
    }

    const hasActiveScanOrigin = (
      sessionID: SessionID,
      enclosingOwner: DrainGuard.DrainOwner | undefined,
    ): boolean => {
      if (enclosingOwner === undefined) return false
      if (hasActiveScanOriginForMeta(sessionID, enclosingOwner, enclosingOwner.cancelOriginTokens)) return true
      if (enclosingOwner.token !== undefined && enclosingOwner.token !== enclosingOwner) {
        return hasActiveScanOriginForMeta(sessionID, enclosingOwner.token, enclosingOwner.cancelOriginTokens)
      }
      return false
    }

    const hasSharedCancelScan = (a: string, b: string): boolean => {
      const scansA = domainIndex.activeCancelScanTokensByOwner.get(a)
      if (scansA === undefined || scansA.size === 0) return false
      const scansB = domainIndex.activeCancelScanTokensByOwner.get(b)
      if (scansB === undefined || scansB.size === 0) return false
      for (const scanToken of scansA) {
        if (scansB.has(scanToken)) return true
      }
      return false
    }

    const isCancelDerivedOwnerForTarget = (
      sessionID: SessionID,
      enclosingOwner: DrainGuard.DrainOwner | undefined,
      callerDerived: boolean,
      creatorSessionID: string | undefined,
    ): boolean => {
      if (!isCancellingSession(sessionID)) return false
      if (creatorSessionID !== undefined && creatorSessionID !== sessionID && hasSharedCancelScan(creatorSessionID, sessionID)) {
        return true
      }
      if (callerDerived) return true
      return hasActiveScanOrigin(sessionID, enclosingOwner)
    }

    const matchingCancelTargetInTree = (
      sessionID: SessionID,
      ancestors: ReadonlyArray<SessionID>,
      enclosingOwner: DrainGuard.DrainOwner | undefined,
      callerDerived: boolean,
      creatorSessionID: string | undefined,
    ): SessionID | undefined => {
      for (const candidate of ancestors) {
        if (isCancelDerivedOwnerForTarget(candidate, enclosingOwner, callerDerived, creatorSessionID)) {
          return candidate
        }
      }
      if (
        !ancestors.includes(sessionID) &&
        isCancelDerivedOwnerForTarget(sessionID, enclosingOwner, callerDerived, creatorSessionID)
      ) {
        return sessionID
      }
      return undefined
    }

    const withPromptAdmission: Interface["withPromptAdmission"] = <A, E>(
      sessionID: SessionID,
      messageID: MessageID | undefined,
      work: Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      Effect.gen(function* () {
        yield* DrainGuard.assertNotInSqlTransaction("SessionRunState.withPromptAdmission")
        const enclosingOwner = yield* DrainGuard.ActiveDrainOwner
        const enclosingDerived = yield* DrainGuard.isCallerDerivedFromCancel
        const creatorSessionID = DrainGuard.inheritCreatorSessionID(enclosingOwner, sessionID)
        const existingParent = yield* ActivePromptAdmission
        if (
          existingParent !== undefined &&
          existingParent.domainToken === domainToken &&
          existingParent.sessionID === sessionID &&
          !existingParent.finished
        ) {
          if (existingParent.disposedByInstance) {
            return yield* Effect.die(new Error(`Target instance disposed during prompt admission for ${sessionID}`))
          }
          if (existingParent.cancelled) return yield* Effect.interrupt
          if (
            matchingCancelTargetInTree(
              sessionID,
              existingParent.ancestors,
              enclosingOwner,
              enclosingDerived,
              creatorSessionID,
            ) !== undefined
          ) {
            return yield* Effect.interrupt
          }
          return yield* work
        }
        const data = yield* state.get({ forAdmission: true })
        if (!data || data.disposing) return yield* Effect.interrupt
        if (isCancelDerivedOwnerForTarget(sessionID, enclosingOwner, enclosingDerived, creatorSessionID)) {
          return yield* Effect.interrupt
        }
        const tree = yield* activity.resolveTree(sessionID)
        const originJobToken = DrainGuard.inheritOriginJobToken(enclosingOwner)
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.withFiber((selfFiber) =>
            Effect.gen(function* () {
              // Revalidate instance disposal, work-scope liveness, and cancellation-derived provenance
              // (across resolved ancestry so late newly-created descendants cannot bypass an active scan)
              // after async resolveTree immediately before synchronous S1a registration and lease acquisition.
              if (data.disposing || DrainGuard.isScopeClosed(data.workScope)) {
                return yield* Effect.interrupt
              }
              const derivedNow =
                enclosingDerived ||
                enclosingOwner?.isExplicitlyCancelled?.() === true ||
                enclosingOwner?.isDerivedFromCancel?.() === true
              if (
                matchingCancelTargetInTree(sessionID, tree.ancestors, enclosingOwner, derivedNow, creatorSessionID) !==
                undefined
              ) {
                return yield* Effect.interrupt
              }
              // Register provisional admission BEFORE synchronous activity publication so a
              // reentrant cancel observer invoked during publishSync sees and marks this entry;
              // roll back registration if tryAcquireSync refuses or throws.
              const entry: AdmissionEntry = {
                kind: "admission",
                domainToken,
                sessionID,
                ancestors: tree.ancestors,
                ownerSessionID: sessionID,
                creatorSessionID,
                originJobToken,
                cancelOriginTokens: DrainGuard.inheritCancelOriginTokens(enclosingOwner),
                done: Deferred.makeUnsafe<void>(),
                fiber: selfFiber,
                cancelled: false,
                disposedByInstance: false,
                persisting: false,
                handedOff: false,
                handedOffForeign: false,
                finished: false,
                isExplicitlyCancelled: () => entry.cancelled,
                isDerivedFromCancel: () =>
                  enclosingDerived ||
                  enclosingOwner?.isExplicitlyCancelled?.() === true ||
                  enclosingOwner?.isDerivedFromCancel?.() === true,
              }
              const removeFromRegistry = (): void => {
                if (entry.finished) return
                entry.finished = true
                entry.fiber = undefined
                if (enclosingOwner !== undefined) DrainGuard.removeEdge(enclosingOwner, entry)
                data.admissions.delete(entry)
                removeFromIndex(domainIndex.activeAdmissionsBySession, sessionID, entry)
                retireDomainRunIndexIfUnused(domainToken, domainIndex)
              }
              const finishAdmissionDone = (): void => {
                Deferred.doneUnsafe(entry.done, Exit.void)
                const untrack = entry.untrackPending
                entry.untrackPending = undefined
                untrack?.()
              }
              if (enclosingOwner !== undefined) DrainGuard.addEdge(enclosingOwner, entry)
              data.admissions.add(entry)
              addToIndex(domainIndex.activeAdmissionsBySession, sessionID, entry)
              let lease: ReturnType<typeof activity.tryAcquireSync>
              try {
                lease = activity.tryAcquireSync(tree.rootID, sessionID, {
                  messageID,
                  ancestors: tree.ancestors,
                })
              } catch (err) {
                removeFromRegistry()
                finishAdmissionDone()
                throw err
              }
              if (!lease) {
                removeFromRegistry()
                finishAdmissionDone()
                return yield* Effect.interrupt
              }
              return yield* Effect.gen(function* () {
                if (entry.disposedByInstance) {
                  return yield* Effect.die(new Error(`Target instance disposed during prompt admission for ${sessionID}`))
                }
                if (entry.cancelled) return yield* Effect.interrupt
                return yield* restore(
                  work.pipe(
                    Effect.provideService(ActivePromptAdmission, entry),
                    Effect.provideService(DrainGuard.ActiveDrainOwner, entry),
                  ),
                )
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    removeFromRegistry()
                    try {
                      lease.release()
                    } finally {
                      finishAdmissionDone()
                    }
                  }),
                ),
              )
            }),
          ),
        )
      })

    const isAdmissionEntryCancelled = (sessionID: SessionID, current: AdmissionEntry): boolean =>
      current.cancelled ||
      matchingCancelTargetInTree(
        sessionID,
        current.ancestors,
        current,
        current.isDerivedFromCancel?.() === true,
        current.creatorSessionID,
      ) !== undefined

    const isAdmissionCancelled: Interface["isAdmissionCancelled"] = (sessionID) =>
      Effect.gen(function* () {
        const current = yield* ActivePromptAdmission
        if (current !== undefined && current.domainToken === domainToken && current.sessionID === sessionID) {
          return isAdmissionEntryCancelled(sessionID, current)
        }
        return isCancellingSession(sessionID)
      })

    const getAdmissionCancelCheck: Interface["getAdmissionCancelCheck"] = (sessionID) =>
      Effect.gen(function* () {
        const current = yield* ActivePromptAdmission
        if (current !== undefined && current.domainToken === domainToken && current.sessionID === sessionID) {
          return () => isAdmissionEntryCancelled(sessionID, current)
        }
        return () => isCancellingSession(sessionID)
      })

    const beginPersistence: Interface["beginPersistence"] = <A, E>(
      sessionID: SessionID,
      persist: () => Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const checkCancelled = yield* getAdmissionCancelCheck(sessionID)
          const adm = yield* ActivePromptAdmission
          const ownedAdm =
            adm !== undefined && adm.domainToken === domainToken && adm.sessionID === sessionID ? adm : undefined
          const abortIfCancelled = Effect.suspend(() => {
            if (!checkCancelled()) return Effect.void
            if (ownedAdm?.disposedByInstance === true) {
              return Effect.die(new Error(`Target instance disposed during persistence for ${sessionID}`))
            }
            return Effect.interrupt
          })
          yield* abortIfCancelled
          yield* restore(Effect.void)
          yield* abortIfCancelled
          if (ownedAdm !== undefined) ownedAdm.persisting = true

          const batch: EventV2.DeferredListenerBatch = { closed: false, items: [] }
          const writeFiber = yield* Effect.forkDetach(
            persist().pipe(
              Effect.provideService(ActivePromptAdmission, undefined),
              Effect.provideService(EventV2.DeferredPostCommitListeners, batch),
            ),
            { uninterruptible: true, startImmediately: true },
          )
          batch.writerFiber = writeFiber
          const writeExit = yield* Fiber.await(writeFiber).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                batch.closed = true
                batch.writerFiber = undefined
                if (ownedAdm !== undefined) ownedAdm.persisting = false
              }),
            ),
          )
          if (Exit.isFailure(writeExit)) return yield* Exit.failCause(writeExit.cause)
          yield* abortIfCancelled
          yield* restore(Effect.void)
          yield* abortIfCancelled
          yield* restore(
            Effect.forEach(
              batch.items,
              (item) =>
                Effect.gen(function* () {
                  yield* abortIfCancelled
                  yield* item.flush()
                  yield* abortIfCancelled
                }),
              { discard: true },
            ),
          )
          yield* abortIfCancelled
          return writeExit.value
        }),
      )

    const trackDelivery: Interface["trackDelivery"] = Effect.fn("SessionRunState.trackDelivery")(function* (
      targetSessionID: SessionID,
      work: Effect.Effect<void, unknown>,
      targetLocation?: Location.Info,
    ) {
      yield* DrainGuard.assertNotInSqlTransaction("SessionRunState.trackDelivery")
      const data = yield* state.get({ forAdmission: true })
      if (!data || data.disposing) {
        return yield* Effect.die(new Error(`Cannot admit delivery for ${targetSessionID}: instance is disposing`))
      }
      const callerInInterruptCleanup = yield* DrainGuard.CallerInInterruptCleanup
      const enclosingOwner = yield* DrainGuard.ActiveDrainOwner
      const creatorSessionID = DrainGuard.inheritCreatorSessionID(enclosingOwner, targetSessionID)
      const evalDerivedNow = (): boolean =>
        callerInInterruptCleanup ||
        enclosingOwner?.isExplicitlyCancelled?.() === true ||
        enclosingOwner?.isDerivedFromCancel?.() === true
      if (isCancelDerivedOwnerForTarget(targetSessionID, enclosingOwner, evalDerivedNow(), creatorSessionID)) {
        return
      }
      const ctx = yield* InstanceRef
      const ws = yield* WorkspaceRef
      const errLocation = targetLocation ?? toLocation(ctx, ws)
      const tree = yield* activity.resolveTree(targetSessionID)
      const originJobToken = DrainGuard.inheritOriginJobToken(enclosingOwner)
      const contextServices = yield* captureContextServices()

      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (data.disposing) {
            return yield* Effect.die(new Error(`Cannot admit delivery for ${targetSessionID}: instance is disposing`))
          }
          if (
            matchingCancelTargetInTree(
              targetSessionID,
              tree.ancestors,
              enclosingOwner,
              evalDerivedNow(),
              creatorSessionID,
            ) !== undefined
          ) {
            return
          }
          // Register provisional delivery BEFORE synchronous activity publication so a
          // reentrant cancel observer invoked during publishSync sees and marks this entry;
          // roll back registration if tryAcquireSync refuses or throws.
          let derivedSnapshot =
            callerInInterruptCleanup ||
            enclosingOwner?.isExplicitlyCancelled?.() === true ||
            enclosingOwner?.isDerivedFromCancel?.() === true
          let ownerRef = enclosingOwner
          const evalDerived = (): boolean => {
            if (derivedSnapshot) return true
            if (ownerRef?.isExplicitlyCancelled?.() === true || ownerRef?.isDerivedFromCancel?.() === true) {
              derivedSnapshot = true
              return true
            }
            return false
          }
          const entry: DeliveryEntry = {
            kind: "delivery",
            targetSessionID,
            ownerSessionID: targetSessionID,
            creatorSessionID,
            originJobToken,
            cancelOriginTokens: DrainGuard.inheritCancelOriginTokens(enclosingOwner),
            get derivedFromCancel() {
              return evalDerived()
            },
            done: Deferred.makeUnsafe<void>(),
            cancelRequested: false,
            disposing: false,
            isExplicitlyCancelled: () => entry.cancelRequested,
            isDerivedFromCancel: evalDerived,
          }
          let cleaned = false
          const cleanupIndex = (): void => {
            if (cleaned) return
            cleaned = true
            derivedSnapshot = evalDerived()
            ownerRef = undefined
            data.deliveries.delete(entry)
            removeFromIndex(domainIndex.activeDeliveriesBySession, targetSessionID, entry)
            retireDomainRunIndexIfUnused(domainToken, domainIndex)
          }
          data.deliveries.add(entry)
          addToIndex(domainIndex.activeDeliveriesBySession, targetSessionID, entry)

          const finishDeliveryDone = (): void => {
            Deferred.doneUnsafe(entry.done, Exit.void)
            const untrack = entry.untrackPending
            entry.untrackPending = undefined
            untrack?.()
          }
          let lease: ReturnType<typeof activity.tryAcquireSync>
          try {
            lease = activity.tryAcquireSync(tree.rootID, targetSessionID, { ancestors: tree.ancestors })
          } catch (err) {
            cleanupIndex()
            finishDeliveryDone()
            throw err
          }
          if (!lease) {
            cleanupIndex()
            finishDeliveryDone()
            return yield* Effect.die(
              new Error(`Cannot admit delivery for ${targetSessionID}: tree activity is shutting down`),
            )
          }
          if (entry.disposing || data.disposing) {
            const err = new Error(`Cannot admit delivery for ${targetSessionID}: instance is disposing`)
            yield* publishInfraError(targetSessionID, Cause.die(err), errLocation)
            cleanupIndex()
            try {
              lease.release()
            } finally {
              finishDeliveryDone()
            }
            return yield* Effect.die(err)
          }
          const isDeliveryCancelMarked = (): boolean =>
            entry.cancelRequested ||
            matchingCancelTargetInTree(
              targetSessionID,
              tree.ancestors,
              entry,
              entry.derivedFromCancel,
              entry.creatorSessionID,
            ) !== undefined
          if (isDeliveryCancelMarked()) {
            cleanupIndex()
            try {
              lease.release()
            } finally {
              finishDeliveryDone()
            }
            return
          }

          // Clear ambient ActivePromptAdmission at the detached delivery boundary so
          // same-session deliveries never reuse an already-handed-off originating admission.
          const detachedWork = work.pipe(Effect.provideService(ActivePromptAdmission, undefined))

          yield* DrainGuard.forkSupervised(data.workScope, entry, detachedWork, {
            canStart: () => !data.disposing && !entry.disposing && !isDeliveryCancelMarked(),
            contextServices,
            onForked: (fiber, revoke) => {
              entry.fiber = fiber
              entry.revokeWork = revoke
            },
            onSettled: (exit, extInt) =>
              Effect.gen(function* () {
                const cancelled =
                  entry.cancelRequested ||
                  (!entry.disposing &&
                    !data.disposing &&
                    matchingCancelTargetInTree(
                      targetSessionID,
                      tree.ancestors,
                      entry,
                      entry.derivedFromCancel,
                      entry.creatorSessionID,
                    ) !== undefined)
                if (!cancelled) {
                  if (Exit.isFailure(exit) && DrainGuard.hasUnhandledFailureOrDefect(exit.cause)) {
                    yield* publishInfraError(targetSessionID, exit.cause, errLocation)
                    return
                  }
                  if (extInt || entry.disposing || (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))) {
                    const cause = Exit.isFailure(exit) ? exit.cause : Cause.die(new Error("Delivery interrupted"))
                    yield* publishInfraError(targetSessionID, cause, errLocation)
                  }
                }
              }),
            onRelease: () => {
              cleanupIndex()
              try {
                lease.release()
              } finally {
                finishDeliveryDone()
              }
            },
          }).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                cleanupIndex()
                try {
                  lease.release()
                } finally {
                  finishDeliveryDone()
                }
              }),
            ),
          )
        }),
      )
    })

    const idleFor = (sessionID: SessionID, getRunner: () => Runner.Runner<SessionV1.WithParts>): Effect.Effect<void> =>
      status.setIdleIf(sessionID, () => {
        const currentOwner = domainIndex.busyRunnerBySession.get(sessionID)
        return currentOwner === undefined || currentOwner === getRunner() || !currentOwner.busy
      })

    const getOrCreateRunner = Effect.fnUntraced(function* (
      data: Data,
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
    ) {
      const existing = data.runners.get(sessionID)
      if (existing) return existing
      const ctx = yield* InstanceRef
      const ws = yield* WorkspaceRef
      // Recheck membership and disposal state immediately before synchronous creation so
      // concurrent first callers never overwrite a live runner or bypass shutdown tracking.
      const raced = data.runners.get(sessionID)
      if (raced) return raced
      if (data.disposing || DrainGuard.isScopeClosed(data.workScope)) return undefined
      const errLocation = toLocation(ctx, ws)
      let created!: Runner.Runner<SessionV1.WithParts>
      created = Runner.make<SessionV1.WithParts>(data.workScope, {
        domainToken,
        ownerSessionID: sessionID,
        onIdle: idleFor(sessionID, () => created),
        onBusy: status.set(sessionID, { type: "busy" }),
        onInterrupt,
        onError: (cause) => publishInfraError(sessionID, cause, errLocation),
        onPendingDrain: gen.trackPendingDrain,
        onSettledEmpty: () => {
          if (created.hasLiveWork) return
          if (domainIndex.busyRunnerBySession.get(sessionID) === created) domainIndex.busyRunnerBySession.delete(sessionID)
          if (data.disposing) removeFromIndex(domainIndex.activeRunnersBySession, sessionID, created)
          retireDomainRunIndexIfUnused(domainToken, domainIndex)
        },
      })
      data.runners.set(sessionID, created)
      addToIndex(domainIndex.activeRunnersBySession, sessionID, created)
      return created
    })

    const buildHooks = Effect.fnUntraced(function* (
      sessionID: SessionID,
      runnerRef: Runner.Runner<SessionV1.WithParts>,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      shouldReArm?: Effect.Effect<boolean>,
    ) {
      const tree = yield* activity.resolveTree(sessionID)
      const ctx = yield* InstanceRef
      const ws = yield* WorkspaceRef
      const errLocation = toLocation(ctx, ws)
      const contextServices = yield* captureContextServices()
      const adm = yield* ActivePromptAdmission
      const ownedAdm =
        adm !== undefined && adm.domainToken === domainToken && adm.sessionID === sessionID ? adm : undefined
      const callerInInterruptCleanup = yield* DrainGuard.CallerInInterruptCleanup
      const enclosingOwner = yield* DrainGuard.ActiveDrainOwner
      const creatorSessionID = DrainGuard.inheritCreatorSessionID(enclosingOwner, sessionID)
      const isDerivedNow = (): boolean =>
        callerInInterruptCleanup ||
        enclosingOwner?.isExplicitlyCancelled?.() === true ||
        enclosingOwner?.isDerivedFromCancel?.() === true
      const isPreHandoffCancelled = (): boolean =>
        ownedAdm !== undefined && ownedAdm.cancelled && !ownedAdm.disposedByInstance
      const isDescendantCancelling = (): boolean =>
        creatorSessionID !== undefined &&
        creatorSessionID !== sessionID &&
        tree.ancestors.some((anc) => hasSharedCancelScan(creatorSessionID, anc))
      const matchedCancelTarget = (): SessionID | undefined =>
        matchingCancelTargetInTree(sessionID, tree.ancestors, enclosingOwner, isDerivedNow(), creatorSessionID)
      const isRootJobFinalizerWake = (): boolean =>
        enclosingOwner?.kind === "job" && !hasLiveRunner(sessionID)
      const isScanDerived = (): boolean => hasActiveScanOrigin(sessionID, enclosingOwner)
      const hookContext = yield* Effect.context()
      const runForkHook = Effect.runForkWith(hookContext)
      let needsWorkEntryReCancel = false
      const rejectBusyJoin = (): boolean => matchedCancelTarget() !== undefined
      const rejectIdleStart = (): boolean => {
        const matched = matchedCancelTarget()
        if (matched === undefined) return false
        if (matched !== sessionID) return true
        return isDescendantCancelling() || !isRootJobFinalizerWake()
      }
      const rejectBeforeDispatch = (): boolean => {
        const matched = matchedCancelTarget()
        if (matched === undefined) return false
        if (matched !== sessionID) return true
        return isDescendantCancelling() || !isRootJobFinalizerWake()
      }
      const wrapWork = (work: Effect.Effect<SessionV1.WithParts>): Effect.Effect<SessionV1.WithParts> =>
        Effect.suspend(() => {
          if (!needsWorkEntryReCancel) return work
          needsWorkEntryReCancel = false
          // Schedule provenance-filtered re-cancel strictly AFTER work enters its body so callers
          // observing work entry (e.g. shell-background.test.ts:1030) always observe it first while
          // inline awaiting job finalizers cannot deadlock SessionRunState.cancel.
          let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
            timer = undefined
            if (!isCancellingSession(sessionID)) return
            runForkHook(
              DrainGuard.withDetachedOwner(
                undefined,
                runnerRef
                  .cancelMatching(
                    (m) => m.derivedFromCancel || hasActiveScanOriginForMeta(sessionID, m.token, m.cancelOriginTokens),
                  )
                  .pipe(
                    Effect.provideService(DrainGuard.CallerInInterruptCleanup, false),
                    Effect.catchCause(() => Effect.void),
                  ),
              ),
            )
          }, 0)
          return work.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (timer !== undefined) {
                  clearTimeout(timer)
                  timer = undefined
                }
              }),
            ),
          )
        })
      const hooks: Runner.ExecutionHooks<SessionV1.WithParts> = {
        onIdle: idleFor(sessionID, () => runnerRef),
        onBusy: status.set(sessionID, { type: "busy" }),
        onInterrupt,
        onError: (cause) => publishInfraError(sessionID, cause, errLocation),
        shouldReArm,
        contextServices,
        targetSessions: tree.ancestors,
        isPreHandoffCancelled,
        rejectBusyJoin,
        rejectIdleStart,
        markHandedOff: () => {
          if (ownedAdm !== undefined) ownedAdm.handedOff = true
        },
        acquireLease: (): Runner.AcquireLeaseResult => {
          if (activity.isShuttingDown()) return "shutting_down"
          if (ownedAdm !== undefined && ownedAdm.disposedByInstance) return "shutting_down"
          if (ownedAdm !== undefined && ownedAdm.cancelled) return "cancelled"
          const activeOther = domainIndex.busyRunnerBySession.get(sessionID)
          if (activeOther !== undefined && activeOther !== runnerRef && activeOther.busy) return "busy"
          const prevOwner = activeOther
          // Reserve ownership before synchronous activity publication so a re-entrant observer
          // starting another runner for the same session observes runnerRef as busy.
          domainIndex.busyRunnerBySession.set(sessionID, runnerRef)
          const restorePrevOwner = (): void => {
            if (domainIndex.busyRunnerBySession.get(sessionID) !== runnerRef) return
            if (prevOwner !== undefined) {
              domainIndex.busyRunnerBySession.set(sessionID, prevOwner)
              return
            }
            domainIndex.busyRunnerBySession.delete(sessionID)
          }
          let handle: ReturnType<typeof activity.tryAcquireSync>
          try {
            handle = activity.tryAcquireSync(tree.rootID, sessionID, { ancestors: tree.ancestors })
          } catch (err) {
            restorePrevOwner()
            throw err
          }
          if (!handle) {
            restorePrevOwner()
            return "shutting_down"
          }
          // When an idle cancelling root permits a root BackgroundJob finalizer wake (preserving
          // upstream shell-background.test.ts:1030), arm post-entry re-cancel so an inline awaiting
          // finalizer cannot deadlock cancel without racing ahead of work entry.
          if (isCancellingSession(sessionID) && (isDerivedNow() || isScanDerived())) {
            needsWorkEntryReCancel = true
          }
          return {
            release: handle.release,
            onSlotReleased: () => {
              if (domainIndex.busyRunnerBySession.get(sessionID) === runnerRef && !runnerRef.hasLiveWork) {
                domainIndex.busyRunnerBySession.delete(sessionID)
                retireDomainRunIndexIfUnused(domainToken, domainIndex)
              }
            },
          }
        },
        onBusyElsewhere: () => {
          const other = domainIndex.busyRunnerBySession.get(sessionID)
          if (other === undefined || other === runnerRef) return Effect.succeed(Option.none())
          return other.joinIfBusy({
            onInterrupt,
            isPreHandoffCancelled,
            rejectBusyJoin,
            markHandedOff: () => {
              if (ownedAdm !== undefined) {
                ownedAdm.handedOff = true
                ownedAdm.handedOffForeign = true
              }
            },
          })
        },
      }
      return { hooks, wrapWork, rejectBeforeDispatch }
    })

    const assertNotBusy: Interface["assertNotBusy"] = Effect.fn("SessionRunState.assertNotBusy")(function* (
      sessionID: SessionID,
    ) {
      const busy = domainIndex.busyRunnerBySession.get(sessionID)
      if (busy?.busy) return yield* busyError(sessionID)
      const data = yield* state.peek()
      if (data?.runners.get(sessionID)?.busy) return yield* busyError(sessionID)
    })

    const hasLiveRunner = (sessionID: SessionID): boolean => {
      if (domainIndex.busyRunnerBySession.get(sessionID)?.hasLiveWork === true) return true
      const live = domainIndex.activeRunnersBySession.get(sessionID)
      return live !== undefined && [...live].some((r) => r.hasLiveWork)
    }

    const isCancelDerivedForSession = (sessionID: SessionID): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (!isCancellingSession(sessionID)) return false
        const enclosingOwner = yield* DrainGuard.ActiveDrainOwner
        const creator = DrainGuard.inheritCreatorSessionID(enclosingOwner, sessionID)
        if (creator !== undefined && creator !== sessionID && hasSharedCancelScan(creator, sessionID)) return true
        const derived = (yield* DrainGuard.isCallerDerivedFromCancel) || hasActiveScanOrigin(sessionID, enclosingOwner)
        if (!derived) return false
        return !(enclosingOwner?.kind === "job" && !hasLiveRunner(sessionID))
      })

    const handleDisposingBeforeStart = (
      sessionID: SessionID,
      action: string,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
    ): Effect.Effect<SessionV1.WithParts> =>
      Effect.gen(function* () {
        const adm = yield* ActivePromptAdmission
        if (adm !== undefined && adm.domainToken === domainToken && adm.sessionID === sessionID && adm.disposedByInstance) {
          return yield* Effect.die(new Error(`Target instance disposed before ${action} ${sessionID}`))
        }
        if (!isCancellingSession(sessionID)) return yield* Effect.interrupt
        return yield* onInterrupt
      })

    const ensureRunning: Interface["ensureRunning"] = Effect.fn("SessionRunState.ensureRunning")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
      shouldReArm?: Effect.Effect<boolean>,
    ) {
      yield* DrainGuard.assertNotInSqlTransaction("SessionRunState.ensureRunning")
      if (yield* isCancelDerivedForSession(sessionID)) return yield* onInterrupt
      const data = yield* state.get({ forAdmission: true })
      if (!data || data.disposing) {
        return yield* handleDisposingBeforeStart(sessionID, "running", onInterrupt)
      }
      const r = yield* getOrCreateRunner(data, sessionID, onInterrupt)
      if (!r) return yield* handleDisposingBeforeStart(sessionID, "running", onInterrupt)
      const built = yield* buildHooks(sessionID, r, onInterrupt, shouldReArm)
      if (built.rejectBeforeDispatch()) return yield* onInterrupt
      return yield* r.ensureRunning(built.wrapWork(work), built.hooks)
    })

    const startShell: Interface["startShell"] = Effect.fn("SessionRunState.startShell")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
      ready?: Latch.Latch,
      shouldReArm?: Effect.Effect<boolean>,
    ) {
      yield* DrainGuard.assertNotInSqlTransaction("SessionRunState.startShell")
      if (yield* isCancelDerivedForSession(sessionID)) return yield* onInterrupt
      const data = yield* state.get({ forAdmission: true })
      if (!data || data.disposing) {
        return yield* handleDisposingBeforeStart(sessionID, "starting shell for", onInterrupt)
      }
      const r = yield* getOrCreateRunner(data, sessionID, onInterrupt)
      if (!r) return yield* handleDisposingBeforeStart(sessionID, "starting shell for", onInterrupt)
      const built = yield* buildHooks(sessionID, r, onInterrupt, shouldReArm)
      if (built.rejectBeforeDispatch()) return yield* onInterrupt
      return yield* r
        .startShell(built.wrapWork(work), ready, built.hooks)
        .pipe(Effect.catchTag("RunnerBusy", () => Effect.fail(busyError(sessionID))))
    })

    const cancel: Interface["cancel"] = Effect.fn("SessionRunState.cancel")(function* (sessionID: SessionID) {
      yield* DrainGuard.assertNotInSqlTransaction("SessionRunState.cancel")
      const callerFiber = yield* Effect.fiber
      const rawCallerAdm = yield* ActivePromptAdmission
      const callerAdm = rawCallerAdm?.domainToken === domainToken ? rawCallerAdm : undefined
      const cancelContext = yield* Effect.context()
      const runForkCancel = Effect.runForkWith(cancelContext)
      const owners = new Set<string>([sessionID])
      const trackedOwners = new Set<string>()
      const deferredSelfCleanups = new Map<object, () => Effect.Effect<void>>()
      const addDeferredSelfCleanup = (token: object, close: () => Effect.Effect<void>): void => {
        if (!deferredSelfCleanups.has(token)) deferredSelfCleanups.set(token, close)
      }
      const scanKey = sessionID
      const scanToken = {}
      let unregisterScan: (() => void) | undefined
      let ownershipReleased = false
      let runDeferredFollowup: (() => Effect.Effect<void>) | undefined

      const trackOwner = (id: string): void => {
        owners.add(id)
        if (trackedOwners.has(id)) return
        trackedOwners.add(id)
        domainIndex.activeCancelOwners.set(id, (domainIndex.activeCancelOwners.get(id) ?? 0) + 1)
        addToIndex(domainIndex.activeCancelScanTokensByOwner, id, scanToken)
        DrainGuard.addCancelScanTarget(scanToken, id)
      }

      const releaseScanOwnership = (): void => {
        if (ownershipReleased) return
        ownershipReleased = true
        unregisterScan?.()
        unregisterScan = undefined
        const nextScan = (domainIndex.activeCancelScans.get(scanKey) ?? 1) - 1
        if (nextScan > 0) domainIndex.activeCancelScans.set(scanKey, nextScan)
        if (nextScan <= 0) domainIndex.activeCancelScans.delete(scanKey)
        for (const id of trackedOwners) {
          removeFromIndex(domainIndex.activeCancelScanTokensByOwner, id, scanToken)
          const next = (domainIndex.activeCancelOwners.get(id) ?? 1) - 1
          if (next > 0) domainIndex.activeCancelOwners.set(id, next)
          if (next <= 0) domainIndex.activeCancelOwners.delete(id)
        }
        trackedOwners.clear()
        retireDomainRunIndexIfUnused(domainToken, domainIndex)
      }

      const cleanupScan = (): void => {
        const deferred = [...deferredSelfCleanups.values()]
        deferredSelfCleanups.clear()
        if (deferred.length === 0) {
          releaseScanOwnership()
          return
        }
        // Preserve cancellation ownership until deferred self-cancelling S1b/S2/S3 physical
        // closures complete and a provenance-filtered follow-up drain cleans up any finalizer work.
        queueMicrotask(() => {
          const followupDrain = runDeferredFollowup
          const followup = Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Effect.forEach(deferred, (close) => close(), { concurrency: "unbounded", discard: true })
              if (followupDrain !== undefined) yield* followupDrain()
            }),
          ).pipe(
            Effect.provideService(DrainGuard.ActiveDrainOwner, undefined),
            Effect.provideService(DrainGuard.CallerInInterruptCleanup, false),
            Effect.provideService(DrainGuard.InRunnerHook, false),
            Effect.provideService(ActivePromptAdmission, undefined),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(Effect.sync(releaseScanOwnership)),
          )
          runForkCancel(followup)
        })
      }

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          unregisterScan = DrainGuard.registerCancelScan(scanToken, domainToken)
          domainIndex.activeCancelScans.set(scanKey, (domainIndex.activeCancelScans.get(scanKey) ?? 0) + 1)
          trackOwner(sessionID)
          return true
        }),
        () =>
          Effect.uninterruptible(
            Effect.gen(function* () {
            const expandDescendants = Effect.fnUntraced(function* () {
              for (const activeDesc of activity.activeDescendantsOf(sessionID)) trackOwner(activeDesc)
              const visited = new Set<string>()
              // Live Set iteration walks every transitive persisted descendant (root -> child -> grandchild)
              // to closure before any job/delivery/runner drain begins.
              for (const owner of owners) {
                if (visited.has(owner)) continue
                visited.add(owner)
                const kids = yield* sessions
                  .children(owner as SessionID)
                  .pipe(Effect.catchCause(() => Effect.succeed([] as SessionV1.Info[])))
                for (const child of kids) trackOwner(child.id)
              }
            })

            // Snapshot pre-existing root admissions, deliveries, runner lifetime tokens, and
            // per-instance background job tokens so both the initial root phase and rescans only
            // cancel original work, cancel-derived follow-ups, or descendant-originated work —
            // preserving independently admitted replacement root runs, dormant-runner replacements,
            // and replacement root background shells (even if a replacement shell reuses a job ID).
            const origRootAdmissions = new Set<AdmissionEntry>(domainIndex.activeAdmissionsBySession.get(sessionID) ?? [])
            const origRootDeliveries = new Set<DeliveryEntry>(domainIndex.activeDeliveriesBySession.get(sessionID) ?? [])
            const origRootRunners = [...(domainIndex.activeRunnersBySession.get(sessionID) ?? [])]
            const origRootLifetimeTokens = new Set<object>()
            for (const r of origRootRunners) {
              for (const tok of r.snapshotLifetimeTokens()) origRootLifetimeTokens.add(tok)
            }
            for (const a of origRootAdmissions) DrainGuard.stampCancelOrigin(a, scanToken)
            for (const d of origRootDeliveries) DrainGuard.stampCancelOrigin(d, scanToken)
            for (const tok of origRootLifetimeTokens) DrainGuard.stampCancelOrigin(tok, scanToken)
            const origRootJobTokens = yield* background.snapshotTokens(
              (j) => j.id === sessionID || j.metadata?.sessionId === sessionID,
            )
            for (const tok of origRootJobTokens) DrainGuard.stampCancelOrigin(tok, scanToken)
            const cyclicDeliveries = new Set<DeliveryEntry>()
            const cyclicAdmissions = new Set<AdmissionEntry>()
            const isDescendantCreator = (creator: string | undefined): boolean =>
              creator !== undefined && creator !== sessionID && owners.has(creator)
            const isOrigJobDescendant = (tok: object | undefined): boolean =>
              tok !== undefined && origRootJobTokens.has(tok)

            const matchesRootTarget = (meta: Runner.LifetimeMeta): boolean =>
              origRootLifetimeTokens.has(meta.token) ||
              meta.derivedFromCancel ||
              isDescendantCreator(meta.creatorSessionID) ||
              isOrigJobDescendant(meta.originJobToken) ||
              DrainGuard.hasCancelOrigin(meta.token, meta.cancelOriginTokens, scanToken)

            const cancelRunnersFor = (
              ids: ReadonlyArray<string>,
              rootDerivedOnly: boolean,
              onDeferredSelfClose?: (token: object, close: () => Effect.Effect<void>) => void,
            ): Effect.Effect<ReadonlyArray<Runner.CancelResult>> => {
              const targets: Array<readonly [Runner.Runner<SessionV1.WithParts>, boolean]> = []
              const seen = new Set<Runner.Runner<SessionV1.WithParts>>()
              for (const id of ids) {
                const set = domainIndex.activeRunnersBySession.get(id as SessionID)
                if (!set) continue
                const filterRoot = rootDerivedOnly && id === sessionID
                for (const r of set) {
                  if (seen.has(r)) continue
                  seen.add(r)
                  targets.push([r, filterRoot])
                }
              }
              if (targets.length === 0) return Effect.succeed([])
              const runnerCancelOpts = onDeferredSelfClose !== undefined ? { onDeferredSelfClose } : undefined
              return Effect.forEach(
                targets,
                ([r, filterRoot]) =>
                  filterRoot
                    ? r.cancelMatching(matchesRootTarget, runnerCancelOpts)
                    : r.cancelMatching(() => true, runnerCancelOpts),
                { concurrency: "unbounded" },
              )
            }

            const shouldCancelDelivery = (id: string, d: DeliveryEntry, rootDerivedOnly: boolean): boolean => {
              if (cyclicDeliveries.has(d)) return false
              if (
                rootDerivedOnly &&
                id === sessionID &&
                !origRootDeliveries.has(d) &&
                !d.derivedFromCancel &&
                !isDescendantCreator(d.creatorSessionID) &&
                !isOrigJobDescendant(d.originJobToken) &&
                !DrainGuard.hasCancelOrigin(d, d.cancelOriginTokens, scanToken)
              ) {
                return false
              }
              return true
            }

            const markDeliveriesCancelledFor = (ids: ReadonlyArray<string>, rootDerivedOnly: boolean): number => {
              let newlyMarked = 0
              for (const id of ids) {
                const set = domainIndex.activeDeliveriesBySession.get(id as SessionID)
                if (!set) continue
                for (const d of set) {
                  if (!shouldCancelDelivery(id, d, rootDerivedOnly)) continue
                  if (!d.cancelRequested) {
                    d.cancelRequested = true
                    newlyMarked += 1
                  }
                }
              }
              return newlyMarked
            }

            const cancelDeliveriesFor = (
              ids: ReadonlyArray<string>,
              rootDerivedOnly: boolean,
              excludeFiber?: Fiber.Fiber<unknown, unknown>,
              onDeferredSelfClose?: (token: object, close: () => Effect.Effect<void>) => void,
            ): Effect.Effect<number> => {
              const targetDeliveries = new Set<DeliveryEntry>()
              for (const id of ids) {
                const set = domainIndex.activeDeliveriesBySession.get(id as SessionID)
                if (!set) continue
                for (const d of set) {
                  if (!shouldCancelDelivery(id, d, rootDerivedOnly)) continue
                  targetDeliveries.add(d)
                }
              }
              if (targetDeliveries.size === 0) return Effect.succeed(0)
              return Effect.forEach(
                [...targetDeliveries],
                (d) => {
                  const wasNew = !d.cancelRequested
                  return drainDelivery(d, excludeFiber, true, onDeferredSelfClose).pipe(
                    Effect.map((drained) => {
                      if (!drained) cyclicDeliveries.add(d)
                      return drained || wasNew ? 1 : 0
                    }),
                  )
                },
                { concurrency: "unbounded" },
              ).pipe(Effect.map((counts) => counts.reduce<number>((sum, n) => sum + n, 0)))
            }

            const filterJob = (job: BackgroundJob.Info, meta?: BackgroundJob.CancelMatchMeta): boolean => {
              const isDescendant =
                (job.type === "agent" && job.id !== sessionID && owners.has(job.id)) ||
                (typeof job.metadata?.sessionId === "string" &&
                  job.metadata.sessionId !== sessionID &&
                  owners.has(job.metadata.sessionId)) ||
                (typeof job.metadata?.parentSessionId === "string" &&
                  job.metadata.parentSessionId !== sessionID &&
                  owners.has(job.metadata.parentSessionId))
              if (isDescendant) return true
              return (
                (meta !== undefined && (origRootJobTokens.has(meta.token) || origRootJobTokens.has(meta.originJobToken))) ||
                DrainGuard.hasCancelOrigin(meta?.token, meta?.cancelOriginTokens, scanToken) ||
                meta?.derivedFromCancel === true ||
                isDescendantCreator(meta?.creatorSessionID)
              )
            }

            const shouldCancelAdmission = (id: string, adm: AdmissionEntry, rootDerivedOnly: boolean): boolean => {
              if (adm.finished) return false
              if (
                rootDerivedOnly &&
                id === sessionID &&
                !origRootAdmissions.has(adm) &&
                adm.isDerivedFromCancel?.() !== true &&
                !isDescendantCreator(adm.creatorSessionID) &&
                !isOrigJobDescendant(adm.originJobToken) &&
                !DrainGuard.hasCancelOrigin(adm, adm.cancelOriginTokens, scanToken)
              ) {
                return false
              }
              return true
            }

            const markMatchingAdmissionsCancelled = (
              ids: ReadonlyArray<string>,
              rootDerivedOnly: boolean,
              excludeSelf = true,
            ): number => {
              let newlyMarked = 0
              for (const id of ids) {
                const set = domainIndex.activeAdmissionsBySession.get(id as SessionID)
                if (!set) continue
                for (const adm of set) {
                  if (!shouldCancelAdmission(id, adm, rootDerivedOnly)) continue
                  if (excludeSelf && (adm === callerAdm || adm.fiber === callerFiber)) {
                    if (!adm.handedOff && !adm.cancelled) {
                      adm.cancelled = true
                      newlyMarked += 1
                    }
                    continue
                  }
                  if (!adm.cancelled) {
                    adm.cancelled = true
                    newlyMarked += 1
                  }
                  interruptAdmissionSafely(adm, false)
                }
              }
              return newlyMarked
            }

            const cancelAdmissionsFor = (
              ids: ReadonlyArray<string>,
              rootDerivedOnly: boolean,
              excludeSelf = true,
              onDeferredSelfClose?: (token: object, close: () => Effect.Effect<void>) => void,
            ): Effect.Effect<number> => {
              const targetAdmissions = new Set<AdmissionEntry>()
              for (const id of ids) {
                const set = domainIndex.activeAdmissionsBySession.get(id as SessionID)
                if (!set) continue
                for (const adm of set) {
                  if (adm.handedOff || cyclicAdmissions.has(adm)) continue
                  if (!shouldCancelAdmission(id, adm, rootDerivedOnly)) continue
                  if (excludeSelf && (adm === callerAdm || adm.fiber === callerFiber)) {
                    if (onDeferredSelfClose !== undefined && !Deferred.isDoneUnsafe(adm.done)) {
                      onDeferredSelfClose(adm, () => Deferred.await(adm.done))
                    }
                    continue
                  }
                  targetAdmissions.add(adm)
                }
              }
              if (targetAdmissions.size === 0) return Effect.succeed(0)
              return Effect.forEach(
                [...targetAdmissions],
                (adm) =>
                  Effect.gen(function* () {
                    const wasNew = !adm.cancelled
                    adm.cancelled = true
                    interruptAdmissionSafely(adm, false)
                    if (adm.handedOff || Deferred.isDoneUnsafe(adm.done)) return wasNew ? 1 : 0
                    const res = yield* DrainGuard.runDrain(adm, {
                      drain: Deferred.await(adm.done),
                      onCycle: Effect.void,
                    })
                    if (!res.drained) {
                      cyclicAdmissions.add(adm)
                      if (onDeferredSelfClose !== undefined && !adm.handedOff && !Deferred.isDoneUnsafe(adm.done)) {
                        onDeferredSelfClose(adm, () => Deferred.await(adm.done))
                      }
                    }
                    return res.drained || wasNew ? 1 : 0
                  }),
                { concurrency: "unbounded" },
              ).pipe(Effect.map((counts) => counts.reduce<number>((sum, n) => sum + n, 0)))
            }

            const stopTree = (includeRoot: boolean, isFollowup = false) =>
              Effect.gen(function* () {
                yield* expandDescendants()
                const ids = [...owners].filter((id) => includeRoot || id !== sessionID)
                // Mark matching deliveries cancelled BEFORE interrupting shared pre-handoff admission fibers
                const delMarked = markDeliveriesCancelledFor(ids, true)
                const admMarked = markMatchingAdmissionsCancelled(ids, true, !isFollowup)
                const deferHandler = isFollowup ? undefined : addDeferredSelfCleanup
                const [jobs, deliveryCount, admDrained, runnerResults] = yield* Effect.all(
                  [
                    cancelBackgroundJobsPass(background, owners, {
                      onOwner: trackOwner,
                      filter: filterJob,
                      onClosing: () => cancelRunnersFor([...owners], true, deferHandler).pipe(Effect.asVoid),
                      ...(isFollowup
                        ? {}
                        : {
                            onDeferredSelfClose: (close, token) => {
                              addDeferredSelfCleanup(token ?? close, close)
                            },
                          }),
                    }),
                    cancelDeliveriesFor(ids, true, isFollowup ? undefined : callerFiber, deferHandler),
                    cancelAdmissionsFor(ids, true, !isFollowup, deferHandler),
                    cancelRunnersFor(ids, true, deferHandler),
                  ],
                  { concurrency: "unbounded" },
                )
                const activeRunners = runnerResults.filter((r) => r.tag !== "Idle" || r.progressed).length
                return { jobs, total: jobs + deliveryCount + admDrained + activeRunners + delMarked + admMarked }
              })

            yield* expandDescendants()
            markDeliveriesCancelledFor([sessionID], true)
            markMatchingAdmissionsCancelled([sessionID], true)
            const hasLiveBusy = (): boolean => {
              const liveRunners = domainIndex.activeRunnersBySession.get(sessionID)
              return (
                domainIndex.busyRunnerBySession.get(sessionID)?.busy === true ||
                (liveRunners !== undefined && [...liveRunners].some((r) => r.busy))
              )
            }
            runDeferredFollowup = () =>
              Effect.gen(function* () {
                cyclicDeliveries.clear()
                cyclicAdmissions.clear()
                for (let pass = 0; pass < MAX_CANCEL_PASSES; pass++) {
                  const res = yield* stopTree(true, true)
                  if (res.total === 0) {
                    if (!hasLiveBusy()) {
                      const cur = yield* status.get(sessionID)
                      if (cur.type !== "idle") {
                        yield* status
                          .setIdleIf(sessionID, () => !hasLiveBusy(), {
                            gateLocalClear: true,
                            expectedLocal: cur,
                          })
                          .pipe(Effect.catchCause(() => Effect.void))
                      }
                    }
                    return
                  }
                }
              })
            const rootRunners = origRootRunners
            const hasLiveRootRunner = origRootLifetimeTokens.size > 0
            // For sessions without a live root runner, emit gated idle strictly BEFORE draining
            // root deliveries so Status(idle) < active: 0 without clobbering concurrent replacements.
            // Isolate idle-listener defects so delivery draining and convergence always complete first.
            const rootPhase = hasLiveRootRunner
              ? Effect.all(
                  [
                    Effect.forEach(
                      rootRunners,
                      (r) => r.cancelMatching(matchesRootTarget, { onDeferredSelfClose: addDeferredSelfCleanup }),
                      { concurrency: "unbounded" },
                    ),
                    cancelDeliveriesFor([sessionID], true, callerFiber, addDeferredSelfCleanup),
                  ],
                  { concurrency: "unbounded" },
                ).pipe(Effect.map(([results, delCount]) => [results, delCount, undefined as Cause.Cause<never> | undefined] as const))
              : Effect.gen(function* () {
                  let idleFailure: Cause.Cause<never> | undefined
                  if (!hasLiveBusy()) {
                    const cur = yield* status.get(sessionID)
                    if (rootRunners.length === 0 || cur.type !== "idle") {
                      const idleExit = yield* Effect.exit(
                        status.setIdleIf(sessionID, () => !hasLiveBusy(), {
                          gateLocalClear: true,
                          expectedLocal: cur.type !== "idle" ? cur : null,
                        }),
                      )
                      if (Exit.isFailure(idleExit)) idleFailure = idleExit.cause
                    }
                  }
                  const delCount = yield* cancelDeliveriesFor([sessionID], true, callerFiber, addDeferredSelfCleanup)
                  return [[] as ReadonlyArray<Runner.CancelResult>, delCount, idleFailure] as const
                })
            const [[rootResults, , rootIdleFailure]] = yield* Effect.all([rootPhase, stopTree(false)], {
              concurrency: "unbounded",
            })

            const stopped = reduceStateTags(rootResults.map((r) => r.tag))

            for (let pass = 0; pass < MAX_CANCEL_PASSES; pass++) {
              const res = yield* stopTree(true)
              if (res.total === 0) {
                let finalIdleFailure = rootIdleFailure
                // Recheck LIVE domain runner ownership (not stale rootRunners snapshot) before any fallback idle
                if (!hasLiveBusy()) {
                  const cur = yield* status.get(sessionID)
                  if (cur.type !== "idle") {
                    const fallbackExit = yield* Effect.exit(
                      status.setIdleIf(sessionID, () => !hasLiveBusy(), {
                        gateLocalClear: true,
                        expectedLocal: cur,
                      }),
                    )
                    if (finalIdleFailure === undefined && Exit.isFailure(fallbackExit)) {
                      finalIdleFailure = fallbackExit.cause
                    }
                  }
                }
                if (finalIdleFailure !== undefined) return yield* Effect.failCause(finalIdleFailure)
                return stopped
              }
            }
            return yield* Effect.die(new Error(`SessionRunState.cancel exceeded ${MAX_CANCEL_PASSES} passes`))
          }),
          ),
        () => Effect.sync(cleanupScan),
      )
    })

    return Service.of({
      assertNotBusy,
      cancel,
      ensureRunning,
      startShell,
      withPromptAdmission,
      trackDelivery,
      isAdmissionCancelled,
      getAdmissionCancelCheck,
      beginPersistence,
      isCancellingSession,
      diagnostics,
    })
  }),
)

function busyError(sessionID: SessionID) {
  return new Session.BusyError({ sessionID })
}

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [BackgroundJob.node, Session.node, SessionStatus.node, SessionTreeActivity.node, EventV2Bridge.node],
})

export * as SessionRunState from "./run-state"
