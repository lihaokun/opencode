export * as BackgroundJob from "./background-job"

import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope, SynchronizedRef } from "effect"
import { DrainGuard } from "./drain-guard"
import { Identifier } from "./id/id"
import { makeGlobalNode } from "./effect/app-node"

export type Status = "running" | "completed" | "error" | "cancelled"

export type Info = {
  id: string
  type: string
  title?: string
  status: Status
  started_at: number
  completed_at?: number
  output?: string
  error?: string
  metadata?: Record<string, unknown>
}

export interface Lease {
  readonly release: () => void
  readonly onDisposed?: () => void
  readonly onCleanup?: () => void
  readonly ancestors?: ReadonlyArray<string>
}

export interface MakeOptions {
  readonly domainToken?: string | symbol
  readonly prepareLease?: (info: Info) => Effect.Effect<(() => Lease | undefined) | undefined>
  readonly onCleanup?: (info: Info) => void
  readonly onDisposed?: (info: Info) => void
  readonly onPendingDrain?: (owner: DrainGuard.DrainOwner, done: Deferred.Deferred<void>) => (() => void) | void
  readonly onSettledEmpty?: () => void
  readonly cancelOutput?: (info: Info) => string | undefined
}

export interface CancelMatchMeta {
  readonly token: object
  readonly originJobToken: object
  readonly cancelOriginTokens?: ReadonlySet<object>
  readonly derivedFromCancel: boolean
  readonly creatorSessionID?: string
}

export interface CancelMatchingOptions {
  readonly output?: (job: Info) => string | undefined
  readonly onMarked?: (marked: ReadonlyArray<Info>) => void
  readonly onClosing?: (closing: ReadonlyArray<Info>) => Effect.Effect<void>
  readonly onDrained?: (info: Info) => void
  readonly onDeferredSelfClose?: (close: () => Effect.Effect<void>, token?: object) => void
}

export class BackgroundJobDisposedError extends Schema.TaggedErrorClass<BackgroundJobDisposedError>()(
  "BackgroundJobDisposed",
  { id: Schema.String },
) {}

type JobLifecycle = DrainGuard.DrainOwner & {
  readonly kind: "job"
  readonly token: object
  readonly workScope: Scope.Closeable
  readonly branchFibers: Map<Fiber.Fiber<unknown, unknown>, (opts?: DrainGuard.RevokeOptions) => void>
  readonly closed: Deferred.Deferred<void>
  readonly done: Deferred.Deferred<Info>
  readonly initialInfo: Info
  readonly derivedFromCancel: boolean
  readonly ownerSessionID?: string
  readonly creatorSessionID?: string
  readonly ancestors?: ReadonlyArray<string>
  readonly originJobToken: object
  readonly cancelOriginTokens?: ReadonlySet<object>
  readonly onCleanup?: (info: Info) => void
  readonly onDisposed?: (info: Info) => void
  readonly detachOwner: () => void
  lease?: Lease
  finalInfo?: Info
  startingBranches: number
  closing: boolean
  preventStart: boolean
  scopeClosed: boolean
  finalized: boolean
  disposedByShutdown: boolean
  explicitCancel: boolean
  infrastructureLost: boolean
  untrackPending?: () => void
}

type Active = {
  info: Info
  done: Deferred.Deferred<Info>
  lc: JobLifecycle
  token: object
  pending: number
  next: number
  output?: { sequence: number; text: string }
  tail: Deferred.Deferred<void>
}

type ProvisionalEntry = {
  readonly info: Info
  readonly owner: DrainGuard.DrainOwner
  readonly done: Deferred.Deferred<void>
  committing: boolean
  untrackPending?: () => void
}

type State = {
  jobs: SynchronizedRef.SynchronizedRef<Map<string, Active>>
  scope: Scope.Scope
  liveLifecycles: Set<JobLifecycle>
  provisionalTokens: Map<object, ProvisionalEntry>
  disposed: boolean
}

type SettleResult =
  | { readonly _tag: "None"; readonly info?: Info }
  | {
      readonly _tag: "Terminal"
      readonly info: Info
      readonly done: Deferred.Deferred<Info>
      readonly lc: JobLifecycle
    }

type StartResult =
  | { readonly _tag: "Disposed"; readonly workScope?: Scope.Closeable; readonly lease?: Lease }
  | { readonly _tag: "Existing"; readonly info: Info }
  | { readonly _tag: "Started"; readonly info: Info; readonly lc: JobLifecycle; readonly token: object }

type ExtendResult =
  | { readonly extended: false }
  | {
      readonly extended: true
      readonly lc: JobLifecycle
      readonly previous: Deferred.Deferred<void>
      readonly tail: Deferred.Deferred<void>
      readonly token: object
      readonly sequence: number
    }

type CancelResult =
  | { readonly info: undefined; readonly lc: undefined }
  | {
      readonly info: Info
      readonly done?: Deferred.Deferred<Info>
      readonly lc?: JobLifecycle
      readonly terminal: boolean
    }

export type StartInput = {
  id?: string
  type: string
  title?: string
  metadata?: Record<string, unknown>
  run: Effect.Effect<string, unknown>
}

export type ExtendInput = {
  id: string
  run: Effect.Effect<string, unknown>
}

export type WaitInput = {
  id: string
  timeout?: number
}

export type WaitResult = {
  info?: Info
  timedOut: boolean
}

export interface Interface {
  readonly list: () => Effect.Effect<Info[]>
  readonly listAll: () => Effect.Effect<Info[]>
  readonly snapshotTokens: (match: (job: Info) => boolean) => Effect.Effect<ReadonlySet<object>>
  readonly get: (id: string) => Effect.Effect<Info | undefined>
  readonly start: (input: StartInput) => Effect.Effect<Info>
  readonly extend: (input: ExtendInput) => Effect.Effect<boolean>
  readonly wait: (input: WaitInput) => Effect.Effect<WaitResult>
  readonly cancel: (id: string, options?: { output?: string }) => Effect.Effect<Info | undefined>
  readonly cancelMatching: (
    match: (job: Info, meta?: CancelMatchMeta) => boolean,
    options?: CancelMatchingOptions,
  ) => Effect.Effect<ReadonlyArray<Info>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/BackgroundJob") {}

function cloneInfo(info: Info): Info {
  return {
    ...info,
    ...(info.metadata ? { metadata: { ...info.metadata } } : {}),
  }
}

function snapshot(job: Active): Info {
  // Retain job.info for get()/list() because scope disposal interrupts work without promising
  // settlement to registry queries; lc.finalInfo supplies the terminal cancelled snapshot to
  // wait() and onCleanup() callbacks.
  return cloneInfo(job.info)
}

function safeErrorText(cause: Cause.Cause<unknown>): string {
  try {
    const err = Cause.squash(cause)
    if (err instanceof Error) return typeof err.message === "string" ? err.message : String(err)
    if (typeof err === "string") return err
    return String(err)
  } catch {
    return "Background job failed"
  }
}

function revokePendingBranches(lc: JobLifecycle): void {
  lc.preventStart = true
  for (const rw of [...lc.branchFibers.values()]) rw()
}

export function makeWith(options?: MakeOptions): Effect.Effect<Interface, never, Scope.Scope> {
  return Effect.gen(function* () {
    const state: State = {
      jobs: yield* SynchronizedRef.make(new Map<string, Active>()),
      scope: yield* Scope.Scope,
      liveLifecycles: new Set<JobLifecycle>(),
      provisionalTokens: new Map<object, ProvisionalEntry>(),
      disposed: false,
    }

    let finalizingCount = 0
    let settledEmptyNotified = false
    const notifySettledEmpty = (): void => {
      if (
        settledEmptyNotified ||
        options?.onSettledEmpty === undefined ||
        !state.disposed ||
        state.liveLifecycles.size > 0 ||
        state.provisionalTokens.size > 0 ||
        finalizingCount > 0
      ) {
        return
      }
      settledEmptyNotified = true
      try {
        options.onSettledEmpty()
      } catch {}
    }

    function tryFinalize(lc: JobLifecycle): void {
      if (lc.finalized || !lc.scopeClosed || lc.startingBranches > 0 || lc.branchFibers.size > 0) return
      lc.finalized = true
      finalizingCount += 1
      try {
        lc.detachOwner()
        state.liveLifecycles.delete(lc)
        if (lc.disposedByShutdown || lc.infrastructureLost || (state.disposed && lc.finalInfo === undefined)) {
          if (lc.finalInfo === undefined) {
            lc.finalInfo = { ...cloneInfo(lc.initialInfo), status: "cancelled", completed_at: Date.now() }
          }
          try {
            lc.lease?.onDisposed?.()
          } catch {}
          try {
            lc.onDisposed?.(cloneInfo(lc.initialInfo))
          } catch {}
        }
        try {
          lc.lease?.onCleanup?.()
        } catch {}
        try {
          lc.onCleanup?.(cloneInfo(lc.finalInfo ?? lc.initialInfo))
        } catch {}
        try {
          lc.lease?.release()
        } catch {}
        Deferred.doneUnsafe(lc.done, Exit.succeed(cloneInfo(lc.finalInfo ?? lc.initialInfo)))
        Deferred.doneUnsafe(lc.closed, Exit.void)
        const untrack = lc.untrackPending
        lc.untrackPending = undefined
        untrack?.()
      } finally {
        finalizingCount -= 1
        notifySettledEmpty()
      }
    }

    const closeLifecycle = (
      lc: JobLifecycle,
      selfEnclosing = false,
      onDeferredSelfClose?: (close: () => Effect.Effect<void>, token?: object) => void,
    ): Effect.Effect<boolean> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (Deferred.isDoneUnsafe(lc.closed)) return true
          if (!selfEnclosing) revokePendingBranches(lc)
          const drained = yield* DrainGuard.runDrain(lc, {
            drain: Effect.gen(function* () {
              revokePendingBranches(lc)
              if (!lc.closing) {
                lc.closing = true
                yield* Scope.close(lc.workScope, Exit.void).pipe(
                  Effect.provideService(DrainGuard.CallerInInterruptCleanup, true),
                  Effect.catchCause(() => Effect.void),
                )
                lc.scopeClosed = true
                tryFinalize(lc)
              }
              yield* Deferred.await(lc.closed)
              return true
            }),
            onCycle: Effect.sync(() => {
              const closeEffect: Effect.Effect<void> = Effect.uninterruptible(
                Effect.gen(function* () {
                  revokePendingBranches(lc)
                  if (!lc.closing) {
                    lc.closing = true
                    yield* Scope.close(lc.workScope, Exit.void).pipe(
                      Effect.provideService(DrainGuard.CallerInInterruptCleanup, true),
                      Effect.catchCause(() => Effect.void),
                      Effect.ensuring(
                        Effect.sync(() => {
                          lc.scopeClosed = true
                          tryFinalize(lc)
                        }),
                      ),
                    )
                  }
                  yield* Deferred.await(lc.closed)
                }),
              )
              if (selfEnclosing && onDeferredSelfClose !== undefined) {
                onDeferredSelfClose(() => closeEffect, lc)
                return false
              }
              Effect.runFork(closeEffect)
              if (onDeferredSelfClose !== undefined) {
                onDeferredSelfClose(() => Deferred.await(lc.closed), lc)
              }
              return false
            }),
          })
          return drained.drained ? drained.value : false
        }),
      )

    yield* Scope.addFinalizer(
      state.scope,
      Effect.uninterruptible(
        Effect.gen(function* () {
          state.disposed = true
          const notifyPendingDrain = (lc: JobLifecycle): void => {
            if (Deferred.isDoneUnsafe(lc.closed) || lc.untrackPending !== undefined) return
            const untrack = options?.onPendingDrain?.(lc, lc.closed)
            if (typeof untrack === "function") {
              if (Deferred.isDoneUnsafe(lc.closed)) {
                untrack()
                return
              }
              lc.untrackPending = untrack
            }
          }
          const notifyPendingProvisional = (prov: ProvisionalEntry): void => {
            if (Deferred.isDoneUnsafe(prov.done) || prov.untrackPending !== undefined) return
            const untrack = options?.onPendingDrain?.(prov.owner, prov.done)
            if (typeof untrack === "function") {
              if (Deferred.isDoneUnsafe(prov.done)) {
                untrack()
                return
              }
              prov.untrackPending = untrack
            }
          }
          const cyclicLifecycles = new Set<JobLifecycle>()
          const cyclicProvisionals = new Set<ProvisionalEntry>()
          while (true) {
            const lifecycles = [...state.liveLifecycles].filter(
              (lc) => !cyclicLifecycles.has(lc) && !Deferred.isDoneUnsafe(lc.closed),
            )
            const provisionals = [...state.provisionalTokens.values()].filter(
              (prov) => !cyclicProvisionals.has(prov) && !Deferred.isDoneUnsafe(prov.done),
            )
            if (lifecycles.length === 0 && provisionals.length === 0) break
            const jobs = yield* SynchronizedRef.get(state.jobs)
            for (const job of jobs.values()) {
              if (job.info.status === "running") {
                job.lc.disposedByShutdown = true
              }
            }
            for (const lc of lifecycles) {
              if (lc.finalInfo === undefined) lc.disposedByShutdown = true
              revokePendingBranches(lc)
            }
            if (lifecycles.length > 0) {
              yield* Effect.forEach(
                lifecycles,
                (lc) =>
                  closeLifecycle(lc).pipe(
                    Effect.tap((drained) =>
                      !drained
                        ? Effect.sync(() => {
                            cyclicLifecycles.add(lc)
                            notifyPendingDrain(lc)
                          })
                        : Effect.void,
                    ),
                    Effect.asVoid,
                  ),
                { concurrency: "unbounded", discard: true },
              )
            }
            if (provisionals.length > 0) {
              yield* Effect.forEach(
                provisionals,
                (prov) => {
                  // Synchronous reentrant disposal inside commitLease cannot suspend the active
                  // call stack; treat as a cycle and forward to onPendingDrain so shutdown waits
                  // for rejected-acquisition cleanup and lease release once commitLease unwinds.
                  if (prov.committing) {
                    cyclicProvisionals.add(prov)
                    notifyPendingProvisional(prov)
                    return Effect.void
                  }
                  return DrainGuard.runDrain(prov.owner, {
                    drain: Deferred.await(prov.done),
                    onCycle: Effect.sync(() => {
                      cyclicProvisionals.add(prov)
                      notifyPendingProvisional(prov)
                    }),
                  }).pipe(Effect.asVoid)
                },
                { concurrency: "unbounded", discard: true },
              )
            }
          }
          notifySettledEmpty()
        }),
      ),
    )

    const settle = Effect.fn("BackgroundJob.settle")(function* (
      id: string,
      token: object,
      sequence: number,
      exit: Exit.Exit<string, unknown>,
      externallyInterrupted: boolean,
    ) {
      const completed_at = yield* Clock.currentTimeMillis
      const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [SettleResult, Map<string, Active>] => {
        const job = jobs.get(id)
        if (!job || job.token !== token) return [{ _tag: "None" }, jobs]
        if (job.info.status !== "running") return [{ _tag: "None", info: snapshot(job) }, jobs]
        if (state.disposed || job.lc.disposedByShutdown) return [{ _tag: "None" }, jobs]
        const pending = job.pending - 1
        const output =
          Exit.isSuccess(exit) && (!job.output || sequence > job.output.sequence)
            ? { sequence, text: exit.value }
            : Exit.isFailure(exit) && job.output && job.output.sequence > sequence
              ? undefined
              : job.output
        if (Exit.isSuccess(exit) && pending > 0) {
          return [{ _tag: "None" }, new Map(jobs).set(id, { ...job, pending, output })]
        }
        const status: Exclude<Status, "running"> = Exit.isSuccess(exit)
          ? "completed"
          : Cause.hasInterruptsOnly(exit.cause)
            ? "cancelled"
            : "error"
        if (externallyInterrupted && !job.lc.explicitCancel && !state.disposed) {
          job.lc.infrastructureLost = true
        }
        const nextInfo: Info = {
          ...job.info,
          status,
          completed_at,
          ...(output ? { output: output.text } : {}),
          ...(Exit.isFailure(exit) ? { error: safeErrorText(exit.cause) } : {}),
        }
        const next: Active = { ...job, pending: 0, output, info: nextInfo }
        job.lc.finalInfo = cloneInfo(nextInfo)
        if (Exit.isFailure(exit)) revokePendingBranches(job.lc)
        return [
          { _tag: "Terminal", info: cloneInfo(nextInfo), done: job.done, lc: job.lc },
          new Map(jobs).set(id, next),
        ]
      })
      if (result._tag !== "Terminal") return result.info
      // Ordinary completed/error settlements resolve job.done immediately; worker-initiated
      // cancellation defers job.done resolution to tryFinalize so waiters observe closure strictly
      // after workScope finalizers, onCleanup, and lease release complete.
      if (result.info.status !== "cancelled") {
        yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
      }
      if (!result.lc.closing) {
        result.lc.closing = true
        Effect.runFork(
          Scope.close(result.lc.workScope, Exit.void).pipe(
            Effect.provideService(DrainGuard.CallerInInterruptCleanup, true),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                result.lc.scopeClosed = true
                tryFinalize(result.lc)
              }),
            ),
          ),
        )
      }
      return result.info
    })

    const forkBranch = (
      lc: JobLifecycle,
      id: string,
      token: object,
      sequence: number,
      run: Effect.Effect<string, unknown>,
      tail: Deferred.Deferred<void>,
      previous?: Deferred.Deferred<void>,
    ): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          let branchFiber: Fiber.Fiber<string, unknown> | undefined
          let released = false
          const work: Effect.Effect<string, unknown> =
            previous !== undefined
              ? Deferred.await(previous).pipe(
                  Effect.andThen(
                    Effect.suspend(() => (lc.preventStart || lc.closing || state.disposed ? Effect.interrupt : run)),
                  ),
                  Effect.ensuring(Deferred.succeed(tail, undefined).pipe(Effect.ignore)),
                )
              : run.pipe(Effect.ensuring(Deferred.succeed(tail, undefined).pipe(Effect.ignore)))

          yield* DrainGuard.forkSupervised(lc.workScope, lc, work, {
            startImmediately: true,
            canStart: () => !state.disposed && !lc.closing && !lc.preventStart,
            onForked: (fiber, revoke) => {
              branchFiber = fiber
              lc.startingBranches = Math.max(0, lc.startingBranches - 1)
              if (!released) lc.branchFibers.set(fiber, revoke)
              tryFinalize(lc)
            },
            onSettled: (exit, externallyInterrupted) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(tail, undefined).pipe(Effect.ignore)
                yield* settle(id, token, sequence, exit, externallyInterrupted)
              }),
            onRelease: () => {
              released = true
              Deferred.doneUnsafe(tail, Exit.void)
              if (branchFiber !== undefined) lc.branchFibers.delete(branchFiber)
              tryFinalize(lc)
            },
          })
        }),
      )

    const list: Interface["list"] = () =>
      SynchronizedRef.get(state.jobs).pipe(Effect.map((jobs) => Array.from(jobs.values(), snapshot)))

    const listAll: Interface["listAll"] = list

    const snapshotTokens: Interface["snapshotTokens"] = (match) =>
      SynchronizedRef.get(state.jobs).pipe(
        Effect.map((jobs) => {
          const out = new Set<object>()
          for (const job of jobs.values()) {
            if (match(snapshot(job))) out.add(job.token)
          }
          for (const [token, prov] of state.provisionalTokens) {
            if (match(cloneInfo(prov.info))) out.add(token)
          }
          for (const lc of state.liveLifecycles) {
            if (out.has(lc.token)) continue
            if (match(cloneInfo(lc.finalInfo ?? lc.initialInfo))) out.add(lc.token)
          }
          return out
        }),
      )

    const get: Interface["get"] = (id) =>
      SynchronizedRef.get(state.jobs).pipe(
        Effect.map((jobs) => {
          const job = jobs.get(id)
          return job ? snapshot(job) : undefined
        }),
      )

    const start: Interface["start"] = Effect.fn("BackgroundJob.start")(function* (input) {
      yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.start")
      const id = input.id ?? Identifier.ascending("job")
      const callerInInterruptCleanup = yield* DrainGuard.CallerInInterruptCleanup
      const enclosingOwner = yield* DrainGuard.ActiveDrainOwner
      const metadata = input.metadata !== undefined ? { ...input.metadata } : undefined
      const started_at = yield* Clock.currentTimeMillis
      const initialInfo: Info = {
        id,
        type: input.type,
        title: input.title,
        status: "running",
        started_at,
        metadata,
      }
      const ownerSessionID =
        typeof initialInfo.metadata?.sessionId === "string"
          ? initialInfo.metadata.sessionId
          : initialInfo.type === "agent"
            ? initialInfo.id
            : undefined
      const creatorSessionID = DrainGuard.inheritCreatorSessionID(enclosingOwner, ownerSessionID)
      const done = yield* Deferred.make<Info>()
      const tail = yield* Deferred.make<void>()
      const commitLease = options?.prepareLease !== undefined ? yield* options.prepareLease(cloneInfo(initialInfo)) : undefined

      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          let provisionalToken: object | undefined
          let provisionalEntry: ProvisionalEntry | undefined
          const releaseProvisional = (): void => {
            if (provisionalToken === undefined) return
            const tok = provisionalToken
            const entry = provisionalEntry
            provisionalToken = undefined
            provisionalEntry = undefined
            state.provisionalTokens.delete(tok)
            if (entry !== undefined) {
              Deferred.doneUnsafe(entry.done, Exit.void)
              const untrack = entry.untrackPending
              entry.untrackPending = undefined
              untrack?.()
            }
            notifySettledEmpty()
          }
          return yield* Effect.gen(function* () {
            const result = yield* SynchronizedRef.modifyEffect<Map<string, Active>, StartResult, never, never>(
              state.jobs,
              Effect.fnUntraced(function* (jobs) {
                if (state.disposed) return [{ _tag: "Disposed" }, jobs] as const
                const existing = jobs.get(id)
                if (existing?.info.status === "running") {
                  return [{ _tag: "Existing", info: snapshot(existing) }, jobs] as const
                }
                const token = {}
                const prov: ProvisionalEntry = {
                  info: initialInfo,
                  owner: { kind: "job", token },
                  done: Deferred.makeUnsafe<void>(),
                  committing: false,
                }
                provisionalToken = token
                provisionalEntry = prov
                state.provisionalTokens.set(token, prov)
                const workScope = yield* Scope.make("parallel")
                if (state.disposed) return [{ _tag: "Disposed", workScope }, jobs] as const
                let lease: Lease | undefined
                if (commitLease !== undefined) {
                  prov.committing = true
                  try {
                    lease = commitLease()
                  } finally {
                    prov.committing = false
                  }
                }
                if (commitLease !== undefined && lease === undefined) {
                  return [{ _tag: "Disposed", workScope }, jobs] as const
                }
                if (state.disposed) {
                  return [{ _tag: "Disposed", workScope, lease }, jobs] as const
                }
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
                const lc: JobLifecycle = {
                  kind: "job",
                  token,
                  workScope,
                  branchFibers: new Map(),
                  closed: Deferred.makeUnsafe<void>(),
                  done,
                  initialInfo: cloneInfo(initialInfo),
                  get derivedFromCancel() {
                    return evalDerived()
                  },
                  ownerSessionID,
                  creatorSessionID,
                  ancestors: lease?.ancestors,
                  originJobToken: enclosingOwner?.originJobToken ?? token,
                  cancelOriginTokens: DrainGuard.inheritCancelOriginTokens(enclosingOwner),
                  onCleanup: options?.onCleanup,
                  onDisposed: options?.onDisposed,
                  detachOwner: () => {
                    derivedSnapshot = evalDerived()
                    ownerRef = undefined
                  },
                  lease,
                  startingBranches: 1,
                  closing: false,
                  preventStart: false,
                  scopeClosed: false,
                  finalized: false,
                  disposedByShutdown: false,
                  explicitCancel: false,
                  infrastructureLost: false,
                  isExplicitlyCancelled: () => lc.explicitCancel,
                  isDerivedFromCancel: evalDerived,
                }
                state.liveLifecycles.add(lc)
                provisionalToken = undefined
                provisionalEntry = undefined
                state.provisionalTokens.delete(token)
                Deferred.doneUnsafe(prov.done, Exit.void)
                const untrack = prov.untrackPending
                prov.untrackPending = undefined
                untrack?.()
                const job: Active = { info: initialInfo, done, lc, token, pending: 1, next: 1, tail }
                return [{ _tag: "Started", info: snapshot(job), lc, token }, new Map(jobs).set(id, job)] as const
              }),
            )

            if (result._tag === "Disposed") {
              const cancelledInfo: Info = { ...cloneInfo(initialInfo), status: "cancelled", completed_at: Date.now() }
              if (result.workScope !== undefined) yield* Scope.close(result.workScope, Exit.void)
              if (result.lease !== undefined) {
                try {
                  result.lease.onDisposed?.()
                } catch {}
                try {
                  options?.onDisposed?.(cloneInfo(initialInfo))
                } catch {}
                try {
                  result.lease.onCleanup?.()
                } catch {}
                try {
                  options?.onCleanup?.(cloneInfo(cancelledInfo))
                } catch {}
                try {
                  result.lease.release()
                } catch {}
                return yield* Effect.die(new BackgroundJobDisposedError({ id }))
              }
              try {
                options?.onCleanup?.(cloneInfo(cancelledInfo))
              } catch {}
              return yield* Effect.die(new BackgroundJobDisposedError({ id }))
            }
            if (result._tag === "Existing") return result.info
            yield* forkBranch(result.lc, id, result.token, 0, input.run, tail)
            return result.info
          }).pipe(Effect.ensuring(Effect.sync(releaseProvisional)))
        }),
      )
    })

    const extend: Interface["extend"] = Effect.fn("BackgroundJob.extend")(function* (input) {
      yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.extend")
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const tail = yield* Deferred.make<void>()
          const result = yield* SynchronizedRef.modify(
            state.jobs,
            (jobs): readonly [ExtendResult, Map<string, Active>] => {
              if (state.disposed) return [{ extended: false }, jobs]
              const job = jobs.get(input.id)
              if (!job || job.info.status !== "running" || job.lc.closing || job.lc.preventStart) {
                return [{ extended: false }, jobs]
              }
              job.lc.startingBranches += 1
              return [
                {
                  extended: true,
                  lc: job.lc,
                  previous: job.tail,
                  tail,
                  token: job.token,
                  sequence: job.next,
                },
                new Map(jobs).set(input.id, { ...job, pending: job.pending + 1, next: job.next + 1, tail }),
              ]
            },
          )
          if (!result.extended) return false
          yield* forkBranch(result.lc, input.id, result.token, result.sequence, input.run, result.tail, result.previous)
          return true
        }),
      )
    })

    const wait: Interface["wait"] = Effect.fn("BackgroundJob.wait")(function* (input) {
      yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.wait")
      const job = (yield* SynchronizedRef.get(state.jobs)).get(input.id)
      if (!job) return { timedOut: false }
      if (yield* Deferred.isDone(job.done)) {
        return { info: cloneInfo(yield* Deferred.await(job.done)), timedOut: false }
      }
      if (yield* Deferred.isDone(job.lc.closed)) {
        return { info: cloneInfo(job.lc.finalInfo ?? snapshot(job)), timedOut: false }
      }
      // If a cancellation-derived or scan-stamped job is awaited while its tree has an active
      // cancellation scan (e.g. a runner interruption finalizer starting a late job and awaiting
      // jobs.wait), initiate token-checked cancellation non-blockingly and then observe the
      // captured lifecycle through the standard timeout- and cycle-aware waiting path.
      if (job.info.status === "running") {
        const callerOwner = yield* DrainGuard.ActiveDrainOwner
        const isSelfWait = callerOwner !== undefined && (callerOwner === job.lc || DrainGuard.wouldCycle(callerOwner, job.lc))
        if (!isSelfWait) {
          const targetSessions: string[] = []
          if (job.info.type === "agent") targetSessions.push(job.info.id)
          if (typeof job.info.metadata?.sessionId === "string") targetSessions.push(job.info.metadata.sessionId)
          if (typeof job.info.metadata?.parentSessionId === "string") targetSessions.push(job.info.metadata.parentSessionId)
          if (job.lc.ancestors !== undefined) {
            for (const anc of job.lc.ancestors) targetSessions.push(anc)
          }
          if (
            DrainGuard.isCancelDerivedForActiveScan(
              targetSessions,
              job.token,
              job.lc.cancelOriginTokens,
              job.lc.derivedFromCancel,
              job.lc.creatorSessionID,
              options?.domainToken,
            )
          ) {
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const snapOutput = options?.cancelOutput?.(snapshot(job))
                const marked = yield* markCancelById(
                  input.id,
                  snapOutput !== undefined ? { output: snapOutput } : undefined,
                  job.token,
                )
                if (marked.lc === undefined) return
                const closingLc = marked.lc
                const closingDone = marked.done
                const closingInfo = marked.info
                yield* Effect.forkDetach(
                  DrainGuard.withDetachedOwner(
                    undefined,
                    closeLifecycle(closingLc).pipe(
                      Effect.flatMap((drained) =>
                        drained && closingDone !== undefined && closingInfo !== undefined
                          ? Deferred.succeed(closingDone, closingInfo).pipe(Effect.ignore)
                          : Effect.void,
                      ),
                      Effect.catchCause(() => Effect.void),
                    ),
                  ),
                )
              }),
            )
          }
        }
      }
      if (yield* Deferred.isDone(job.done)) {
        return { info: cloneInfo(yield* Deferred.await(job.done)), timedOut: false }
      }
      if (yield* Deferred.isDone(job.lc.closed)) {
        return { info: cloneInfo(job.lc.finalInfo ?? snapshot(job)), timedOut: false }
      }
      if (input.timeout !== undefined && input.timeout <= 0) {
        return { info: cloneInfo(job.lc.finalInfo ?? snapshot(job)), timedOut: true }
      }

      const waitCore: Effect.Effect<WaitResult> = Deferred.await(job.done).pipe(
        Effect.map((info): WaitResult => ({ info: cloneInfo(info), timedOut: false })),
      )
      const waitEffect: Effect.Effect<WaitResult> =
        input.timeout === undefined
          ? waitCore
          : waitCore.pipe(
              Effect.timeoutOption(input.timeout),
              Effect.map(
                (opt): WaitResult =>
                  Option.isSome(opt)
                    ? opt.value
                    : { info: cloneInfo(job.lc.finalInfo ?? snapshot(job)), timedOut: true },
              ),
            )
      const drained = yield* DrainGuard.runDrain(job.lc, {
        drain: waitEffect,
        onCycle: Effect.sync((): WaitResult => ({ info: cloneInfo(job.lc.finalInfo ?? snapshot(job)), timedOut: true })),
      })
      return drained.value
    })

    const markCancelById = (
      id: string,
      cancelOpts?: { readonly output?: string },
      expectedToken?: object,
    ): Effect.Effect<CancelResult> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.cancel")
          const completed_at = yield* Clock.currentTimeMillis
          return yield* SynchronizedRef.modify(
            state.jobs,
            (jobs): readonly [CancelResult, Map<string, Active>] => {
              const job = jobs.get(id)
              if (!job) return [{ info: undefined, lc: undefined }, jobs]
              if (expectedToken !== undefined && job.token !== expectedToken) {
                return [{ info: undefined, lc: undefined }, jobs]
              }
              if (job.info.status !== "running") {
                return state.liveLifecycles.has(job.lc)
                  ? [{ info: snapshot(job), done: job.done, lc: job.lc, terminal: true }, jobs]
                  : [{ info: snapshot(job), lc: undefined, terminal: true }, jobs]
              }
              job.lc.explicitCancel = true
              revokePendingBranches(job.lc)
              const nextInfo: Info = {
                ...job.info,
                status: "cancelled",
                completed_at,
                ...(cancelOpts?.output !== undefined ? { output: cancelOpts.output } : {}),
              }
              const next: Active = {
                ...job,
                pending: 0,
                ...(cancelOpts?.output !== undefined ? { output: { sequence: job.next, text: cancelOpts.output } } : {}),
                info: nextInfo,
              }
              job.lc.finalInfo = cloneInfo(nextInfo)
              return [{ info: cloneInfo(nextInfo), done: job.done, lc: job.lc, terminal: true }, new Map(jobs).set(id, next)]
            },
          )
        }),
      )

    const cancelById = (
      id: string,
      cancelOpts?: { readonly output?: string },
      expectedToken?: object,
    ): Effect.Effect<Info | undefined> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const result = yield* markCancelById(id, cancelOpts, expectedToken)
          if (result.lc !== undefined) {
            const drained = yield* closeLifecycle(result.lc)
            if (drained && result.done !== undefined && result.info !== undefined) {
              yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
            }
            if (result.terminal && drained && result.done !== undefined) {
              yield* Deferred.await(result.done)
            }
          }
          return result.info
        }),
      )

    const cancel: Interface["cancel"] = Effect.fn("BackgroundJob.cancel")(function* (id, cancelOpts) {
      return yield* cancelById(id, cancelOpts)
    })

    const cancelMatching: Interface["cancelMatching"] = Effect.fn("BackgroundJob.cancelMatching")(function* (
      match,
      cancelOpts,
    ) {
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* DrainGuard.assertNotInSqlTransaction("BackgroundJob.cancelMatching")
          const completed_at = yield* Clock.currentTimeMillis
          const getOutput = cancelOpts?.output
          const onMarked = cancelOpts?.onMarked
          const onClosing = cancelOpts?.onClosing
          const onDrained = cancelOpts?.onDrained
          const onDeferredSelfClose = cancelOpts?.onDeferredSelfClose
          const callerOwner = yield* DrainGuard.ActiveDrainOwner
          const isSelfEnclosing = (lc: JobLifecycle): boolean =>
            callerOwner !== undefined && (callerOwner === lc || DrainGuard.wouldCycle(callerOwner, lc))

          const phase = yield* SynchronizedRef.modify(state.jobs, (jobs) => {
            const markedInfos: Info[] = []
            const toClose: Array<{
              readonly lc: JobLifecycle
              readonly done?: Deferred.Deferred<Info>
              readonly info: Info
              readonly selfEnclosing: boolean
              readonly wasMarked: boolean
            }> = []
            const seenLifecycles = new Set<JobLifecycle>()
            let nextJobs = jobs
            for (const [id, job] of jobs.entries()) {
              seenLifecycles.add(job.lc)
              const meta: CancelMatchMeta = {
                token: job.token,
                originJobToken: job.lc.originJobToken,
                cancelOriginTokens: job.lc.cancelOriginTokens,
                derivedFromCancel: job.lc.derivedFromCancel,
                creatorSessionID: job.lc.creatorSessionID,
              }
              if (job.info.status === "running") {
                const snap = snapshot(job)
                if (!match(snap, meta)) continue
                if (nextJobs === jobs) nextJobs = new Map(jobs)
                job.lc.explicitCancel = true
                const selfEnclosing = isSelfEnclosing(job.lc)
                if (!selfEnclosing) revokePendingBranches(job.lc)
                const output = getOutput?.(snap)
                const nextInfo: Info = {
                  ...job.info,
                  status: "cancelled",
                  completed_at,
                  ...(output !== undefined ? { output } : {}),
                }
                const next: Active = {
                  ...job,
                  pending: 0,
                  ...(output !== undefined ? { output: { sequence: job.next, text: output } } : {}),
                  info: nextInfo,
                }
                job.lc.finalInfo = cloneInfo(nextInfo)
                nextJobs.set(id, next)
                markedInfos.push(cloneInfo(nextInfo))
                toClose.push({ lc: job.lc, done: job.done, info: cloneInfo(nextInfo), selfEnclosing, wasMarked: true })
                continue
              }
              if (state.liveLifecycles.has(job.lc) && match(snapshot(job), meta)) {
                job.lc.explicitCancel = true
                toClose.push({
                  lc: job.lc,
                  done: job.done,
                  info: snapshot(job),
                  selfEnclosing: isSelfEnclosing(job.lc),
                  wasMarked: false,
                })
              }
            }
            // Also drain superseded, physically live lifecycles whose job ID was overwritten
            // by a replacement job so older interrupted cleanup settles before tree cancel returns.
            for (const lc of state.liveLifecycles) {
              if (seenLifecycles.has(lc)) continue
              seenLifecycles.add(lc)
              const snap = cloneInfo(lc.finalInfo ?? lc.initialInfo)
              const meta: CancelMatchMeta = {
                token: lc.token,
                originJobToken: lc.originJobToken,
                cancelOriginTokens: lc.cancelOriginTokens,
                derivedFromCancel: lc.derivedFromCancel,
                creatorSessionID: lc.creatorSessionID,
              }
              if (!match(snap, meta)) continue
              lc.explicitCancel = true
              toClose.push({
                lc,
                done: lc.done,
                info: snap,
                selfEnclosing: isSelfEnclosing(lc),
                wasMarked: false,
              })
            }
            return [{ markedInfos, toClose }, nextJobs] as const
          })

          if (phase.markedInfos.length > 0 && onMarked !== undefined) {
            try {
              onMarked(phase.markedInfos)
            } catch {}
          }

          if (phase.toClose.length > 0) {
            const closeAll = Effect.forEach(
              phase.toClose,
              (item) =>
                Effect.gen(function* () {
                  const drained = yield* closeLifecycle(item.lc, item.selfEnclosing, onDeferredSelfClose)
                  if (drained && item.done !== undefined) {
                    yield* Deferred.succeed(item.done, item.info).pipe(Effect.ignore)
                    yield* Deferred.await(item.done)
                  }
                  if (drained && !item.wasMarked && onDrained !== undefined) {
                    try {
                      onDrained(item.info)
                    } catch {}
                  }
                }),
              { concurrency: "unbounded", discard: true },
            )
            // Run onClosing concurrently with job closure so neither a job finalizer awaiting a runner
            // nor a runner finalizer awaiting background.wait(job) can deadlock cancellation.
            const closingInfos = phase.toClose.map((item) => item.info)
            yield* onClosing !== undefined
              ? Effect.all([closeAll, onClosing(closingInfos).pipe(Effect.catchCause(() => Effect.void))], {
                  concurrency: "unbounded",
                  discard: true,
                })
              : closeAll
          }

          return phase.markedInfos
        }),
      )
    })

    return Service.of({ list, listAll, snapshotTokens, get, start, extend, wait, cancel, cancelMatching })
  })
}

export const make = makeWith()

const layer = Layer.effect(Service, make)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
