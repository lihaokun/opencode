import { Cause, Context, Deferred, Effect, Exit, Fiber, Latch, Option, Schema, Scope, SynchronizedRef } from "effect"
import { DrainGuard } from "@opencode-ai/core/drain-guard"

export const RUNNER_INFRASTRUCTURE_ERROR_REF = "opencode.runner.infrastructure"

const TransferHoldSink = Context.Reference<((release: () => void) => void) | undefined>(
  "@opencode/RunnerTransferHoldSink",
  { defaultValue: () => undefined },
)

export interface Lease {
  readonly release: () => void
  readonly onSlotReleased?: () => void
}

export type AcquireLeaseResult = Lease | "shutting_down" | "cancelled" | "busy" | undefined

export interface ExecutionHooks<A, E = never> {
  readonly onIdle?: Effect.Effect<void>
  readonly onBusy?: Effect.Effect<void>
  readonly onInterrupt?: Effect.Effect<A, E>
  readonly shouldReArm?: Effect.Effect<boolean>
  readonly acquireLease?: () => AcquireLeaseResult
  readonly onBusyElsewhere?: () => Effect.Effect<Option.Option<A>, E>
  readonly isPreHandoffCancelled?: () => boolean
  readonly rejectBusyJoin?: () => boolean
  readonly rejectIdleStart?: () => boolean
  readonly markHandedOff?: () => void
  readonly onError?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
  readonly onReArmError?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
  readonly contextServices?: ReadonlyArray<readonly [string, unknown]>
  readonly targetSessions?: ReadonlyArray<string>
}

type ResolvedHooks<A, E> = {
  readonly onIdle: Effect.Effect<void>
  readonly onBusy: Effect.Effect<void>
  readonly onInterrupt: Effect.Effect<A, E> | undefined
  readonly shouldReArm: Effect.Effect<boolean> | undefined
  readonly acquireLease: (() => AcquireLeaseResult) | undefined
  readonly onBusyElsewhere: (() => Effect.Effect<Option.Option<A>, E>) | undefined
  readonly isPreHandoffCancelled: (() => boolean) | undefined
  readonly rejectBusyJoin: (() => boolean) | undefined
  readonly rejectIdleStart: (() => boolean) | undefined
  readonly markHandedOff: (() => void) | undefined
  readonly onError: ((cause: Cause.Cause<unknown>) => Effect.Effect<void>) | undefined
  readonly onReArmError: ((cause: Cause.Cause<unknown>) => Effect.Effect<void>) | undefined
  readonly contextServices: ReadonlyArray<readonly [string, unknown]> | undefined
  readonly targetSessions: ReadonlyArray<string> | undefined
}

export interface LifetimeMeta {
  readonly token: object
  readonly derivedFromCancel: boolean
  readonly creatorSessionID: string | undefined
  readonly originJobToken: object | undefined
  readonly cancelOriginTokens: ReadonlySet<object> | undefined
}

type RunnerLifetime = DrainGuard.DrainOwner & {
  readonly kind: "runner"
  readonly done: Deferred.Deferred<void>
  readonly derivedFromCancel: boolean
  readonly ownerSessionID?: string
  readonly creatorSessionID?: string
  readonly originJobToken?: object
  readonly cancelOriginTokens?: ReadonlySet<object>
  readonly targetSessions?: ReadonlyArray<string>
  explicitCancel: boolean
  disposed: boolean
  lease?: Lease
  refs: number
  pendingShellLifetime?: RunnerLifetime
  untrackPending?: () => void
  readonly attachLease: (lease?: Lease) => void
  readonly inc: () => void
  readonly dec: () => void
}

export interface CancelResult {
  readonly tag: StateTag
  readonly progressed: boolean
}

export interface CancelMatchingOptions {
  readonly onDeferredSelfClose?: (token: object, close: () => Effect.Effect<void>) => void
}

export interface Runner<A, E = never> {
  readonly state: State<A, E>
  readonly busy: boolean
  readonly hasLiveWork: boolean
  readonly isDerivedFromCancel: boolean
  readonly creatorSessionID: string | undefined
  readonly originJobToken: object | undefined
  readonly joinIfBusy: (hooks?: ExecutionHooks<A, E>) => Effect.Effect<Option.Option<A>, E>
  readonly ensureRunning: (work: Effect.Effect<A, E>, hooks?: ExecutionHooks<A, E>) => Effect.Effect<A, E>
  readonly startShell: (
    work: Effect.Effect<A, E>,
    ready?: Latch.Latch,
    hooks?: ExecutionHooks<A, E>,
  ) => Effect.Effect<A, E | Busy>
  readonly cancel: Effect.Effect<StateTag>
  readonly cancelDetailed: Effect.Effect<CancelResult>
  readonly cancelMatching: (
    predicate: (meta: LifetimeMeta) => boolean,
    opts?: CancelMatchingOptions,
  ) => Effect.Effect<CancelResult>
  readonly snapshotLifetimeTokens: () => ReadonlySet<object>
  readonly markDisposing: () => void
  readonly drainLive: Effect.Effect<void>
}

export type StateTag = State<unknown, unknown>["_tag"]

export class Cancelled extends Schema.TaggedErrorClass<Cancelled>()("RunnerCancelled", {}) {}
export class Busy extends Schema.TaggedErrorClass<Busy>()("RunnerBusy", {}) {}

type RunHandle<A, E> = {
  readonly id: number
  readonly done: Deferred.Deferred<A, E | Cancelled>
  readonly fiber: Fiber.Fiber<A, E>
  readonly revokeWork: (opts?: DrainGuard.RevokeOptions) => void
  readonly hooks: ResolvedHooks<A, E>
  readonly lifetime: RunnerLifetime
}

type PendingHandle<A, E> = {
  readonly id: number
  readonly done: Deferred.Deferred<A, E | Cancelled>
  readonly work: Effect.Effect<A, E>
  readonly hooks: ResolvedHooks<A, E>
  readonly lifetime: RunnerLifetime
}

type ShellHandle<A, E> = {
  readonly id: number
  readonly cancelled: Deferred.Deferred<void>
  readonly ready: Latch.Latch | undefined
  readonly fiber: Fiber.Fiber<A, E>
  readonly revokeWork: (opts?: DrainGuard.RevokeOptions) => void
  readonly hooks: ResolvedHooks<A, E>
  readonly lifetime: RunnerLifetime
}

export type State<A, E> =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Running"; readonly run: RunHandle<A, E> }
  | { readonly _tag: "Shell"; readonly shell: ShellHandle<A, E> }
  | { readonly _tag: "ShellThenRun"; readonly shell: ShellHandle<A, E>; readonly run: PendingHandle<A, E> }

export function safeCausePretty(cause: Cause.Cause<unknown>): string {
  try {
    const s = Cause.pretty(cause)
    if (typeof s === "string" && s.length > 0) return s
  } catch {}
  return "Runner infrastructure execution interrupted"
}

function failDoneSafely<A, E>(done: Deferred.Deferred<A, E | Cancelled>, cause: Cause.Cause<unknown>) {
  if (Cause.hasInterrupts(cause)) {
    return Deferred.die(done, new Error(`Runner interrupted without cancel: ${safeCausePretty(cause)}`)).pipe(
      Effect.asVoid,
    )
  }
  return Deferred.failCause(done, cause as Cause.Cause<E | Cancelled>).pipe(Effect.asVoid)
}

function complete<A, E>(done: Deferred.Deferred<A, E | Cancelled>, exit: Exit.Exit<A, E>) {
  if (Exit.isSuccess(exit)) return Deferred.done(done, exit).pipe(Effect.asVoid)
  if (Cause.hasInterruptsOnly(exit.cause)) return Deferred.fail(done, new Cancelled()).pipe(Effect.asVoid)
  if (Cause.hasInterrupts(exit.cause)) return failDoneSafely(done, exit.cause)
  return Deferred.done(done, exit).pipe(Effect.asVoid)
}

export const make = <A, E = never>(
  scope: Scope.Scope,
  opts?: {
    readonly domainToken?: string | symbol
    readonly ownerSessionID?: string
    readonly onIdle?: Effect.Effect<void>
    readonly onBusy?: Effect.Effect<void>
    readonly onInterrupt?: Effect.Effect<A, E>
    readonly shouldReArm?: Effect.Effect<boolean>
    readonly acquireLease?: () => AcquireLeaseResult
    readonly onError?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
    readonly onReArmError?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
    readonly onPendingDrain?: (owner: DrainGuard.DrainOwner, done: Deferred.Deferred<void>) => (() => void) | void
    readonly onSettledEmpty?: () => void
  },
): Runner<A, E> => {
  type AcquiringEntry = {
    readonly gate: Deferred.Deferred<void>
    readonly owner: DrainGuard.DrainOwner
    readonly lifetime: RunnerLifetime
    readonly tag: "Running" | "Shell"
    untrackPending?: () => void
  }

  const ref = SynchronizedRef.makeUnsafe<State<A, E>>({ _tag: "Idle" })
  const liveLifetimes = new Set<RunnerLifetime>()
  const acquiringEntries = new Set<AcquiringEntry>()
  let ids = 0
  let acquiringLifetime: RunnerLifetime | undefined
  let acquiringTag: "Running" | "Shell" | undefined

  const state = (): State<A, E> => SynchronizedRef.getUnsafe(ref)
  const next = (): number => {
    ids += 1
    return ids
  }

  const resolveHooks = (hooks?: ExecutionHooks<A, E>): ResolvedHooks<A, E> => ({
    onIdle: hooks?.onIdle ?? opts?.onIdle ?? Effect.void,
    onBusy: hooks?.onBusy ?? opts?.onBusy ?? Effect.void,
    onInterrupt: hooks?.onInterrupt ?? opts?.onInterrupt,
    shouldReArm: hooks?.shouldReArm ?? opts?.shouldReArm,
    acquireLease: hooks?.acquireLease ?? opts?.acquireLease,
    onBusyElsewhere: hooks?.onBusyElsewhere,
    isPreHandoffCancelled: hooks?.isPreHandoffCancelled,
    rejectBusyJoin: hooks?.rejectBusyJoin,
    rejectIdleStart: hooks?.rejectIdleStart,
    markHandedOff: hooks?.markHandedOff,
    onError: hooks?.onError ?? opts?.onError,
    onReArmError: hooks?.onReArmError ?? opts?.onReArmError,
    contextServices: hooks?.contextServices,
    targetSessions: hooks?.targetSessions,
  })

  const applyContext = (
    effect: Effect.Effect<void>,
    contextServices?: ReadonlyArray<readonly [string, unknown]>,
  ): Effect.Effect<void> => {
    if (contextServices === undefined || contextServices.length === 0) return effect
    return Effect.updateContext(effect, (ctx: Context.Context<never>) => {
      const map = new Map<string, unknown>(ctx.mapUnsafe)
      for (const [key, value] of contextServices) map.set(key, value)
      return Context.makeUnsafe<never>(map)
    })
  }

  const runSafeHook = (
    effect: Effect.Effect<void>,
    label: string,
    contextServices?: ReadonlyArray<readonly [string, unknown]>,
  ): Effect.Effect<void> =>
    DrainGuard.withRunnerHook(
      applyContext(Effect.suspend(() => effect), contextServices).pipe(
        Effect.catchCause((cause) => Effect.logError(label, { cause })),
      ),
    )

  const reportError = (cause: Cause.Cause<unknown>, hooks?: ResolvedHooks<A, E>): Effect.Effect<void> => {
    const handler = hooks?.onError ?? opts?.onError
    if (handler === undefined) return Effect.void
    return runSafeHook(
      Effect.suspend(() => handler(cause)),
      "runner error hook failed",
    )
  }

  const metaOf = (lt: RunnerLifetime): LifetimeMeta => ({
    token: lt,
    derivedFromCancel: lt.derivedFromCancel,
    creatorSessionID: lt.creatorSessionID,
    originJobToken: lt.originJobToken,
    cancelOriginTokens: lt.cancelOriginTokens,
  })

  // Grab a temporary lifetime hold BEFORE waiting on ref's semaphore so an async
  // finishShell/finishRun onIdle cannot drop active to 0 before the waiting caller commits.
  const grabPreSemaphoreHold = (): RunnerLifetime | undefined => {
    const snap = state()
    if (snap._tag === "Shell" && liveLifetimes.has(snap.shell.lifetime)) {
      snap.shell.lifetime.inc()
      return snap.shell.lifetime
    }
    if (snap._tag === "ShellThenRun" && liveLifetimes.has(snap.shell.lifetime)) {
      snap.shell.lifetime.inc()
      return snap.shell.lifetime
    }
    if (snap._tag === "Running" && liveLifetimes.has(snap.run.lifetime)) {
      snap.run.lifetime.inc()
      return snap.run.lifetime
    }
    if (snap._tag === "Idle") {
      if (acquiringLifetime !== undefined && liveLifetimes.has(acquiringLifetime)) {
        acquiringLifetime.inc()
        return acquiringLifetime
      }
      if (liveLifetimes.size > 0) {
        for (const lt of liveLifetimes) {
          lt.inc()
          return lt
        }
      }
    }
    return undefined
  }

  const notifySettledEmpty = (): void => {
    if (
      opts?.onSettledEmpty !== undefined &&
      state()._tag === "Idle" &&
      acquiringEntries.size === 0 &&
      liveLifetimes.size === 0
    ) {
      try {
        opts.onSettledEmpty()
      } catch {}
    }
  }

  const makeLifetime = (
    derivedFromCancel: boolean,
    creatorSessionID?: string,
    originJobToken?: object,
    enclosingOwner?: DrainGuard.DrainOwner,
    targetSessions?: ReadonlyArray<string>,
    initialLease?: Lease,
  ): RunnerLifetime => {
    let released = false
    let derived = derivedFromCancel
    let ownerRef = enclosingOwner
    const evalDerived = (): boolean => {
      if (derived) return true
      if (ownerRef?.isExplicitlyCancelled?.() === true || ownerRef?.isDerivedFromCancel?.() === true) {
        derived = true
        return true
      }
      return false
    }
    const lt: RunnerLifetime = {
      kind: "runner",
      done: Deferred.makeUnsafe<void>(),
      get derivedFromCancel() {
        return evalDerived()
      },
      ownerSessionID: opts?.ownerSessionID,
      creatorSessionID,
      originJobToken,
      cancelOriginTokens: DrainGuard.inheritCancelOriginTokens(enclosingOwner),
      targetSessions: targetSessions ?? (opts?.ownerSessionID !== undefined ? [opts.ownerSessionID] : undefined),
      explicitCancel: false,
      disposed: false,
      lease: initialLease,
      refs: 0,
      isExplicitlyCancelled: () => lt.explicitCancel,
      isDerivedFromCancel: evalDerived,
      attachLease: (lease?: Lease) => {
        if (lease === undefined) return
        if (released) {
          try {
            lease.release()
          } catch {}
          return
        }
        lt.lease = lease
      },
      inc: () => {
        lt.refs += 1
        liveLifetimes.add(lt)
      },
      dec: () => {
        lt.refs -= 1
        if (lt.refs > 0) return
        if (released) return
        released = true
        derived = evalDerived()
        ownerRef = undefined
        liveLifetimes.delete(lt)
        if (lt.pendingShellLifetime !== undefined) {
          DrainGuard.removeEdge(lt, lt.pendingShellLifetime)
          lt.pendingShellLifetime = undefined
        }
        const lease = lt.lease
        lt.lease = undefined
        try {
          lease?.onSlotReleased?.()
        } catch {}
        try {
          lease?.release()
        } catch {}
        Deferred.doneUnsafe(lt.done, Exit.void)
        const untrack = lt.untrackPending
        lt.untrackPending = undefined
        untrack?.()
        notifySettledEmpty()
      },
    }
    return lt
  }

  const isScanCancelled = (lt: RunnerLifetime): boolean =>
    DrainGuard.hasActiveCancelScanForTargets(lt, lt.cancelOriginTokens, lt.targetSessions, opts?.domainToken)

  const isLifetimeRetiring = (lt: RunnerLifetime): boolean =>
    lt.explicitCancel || lt.disposed || isScanCancelled(lt)

  const awaitDone = (done: Deferred.Deferred<A, E | Cancelled>, onInterrupt?: Effect.Effect<A, E>) =>
    Deferred.await(done).pipe(Effect.catchTag("RunnerCancelled", (e) => onInterrupt ?? Effect.die(e)))

  const stopShell = (shell: ShellHandle<A, E>, cancelLifetime: boolean): Effect.Effect<void> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (cancelLifetime) shell.lifetime.explicitCancel = true
        yield* Deferred.succeed(shell.cancelled, undefined).pipe(Effect.ignore)
        if (shell.ready !== undefined) {
          shell.revokeWork({ onlyIfNotEntered: true })
          yield* Effect.raceFirst(shell.ready.await, Fiber.await(shell.fiber)).pipe(Effect.catchCause(() => Effect.void))
        }
        shell.revokeWork()
        yield* DrainGuard.interruptSafely(shell.fiber)
      }),
    )

  const idleIfCurrent = (hooks: ResolvedHooks<A, E>): Effect.Effect<void> =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (st._tag !== "Idle") return [Effect.void, st] as const
        yield* runSafeHook(hooks.onIdle, "runner idle hook failed", hooks.contextServices)
        return [Effect.void, st] as const
      }),
    ).pipe(Effect.flatten)

  const finishRun = (
    id: number,
    done: Deferred.Deferred<A, E | Cancelled>,
    work: Effect.Effect<A, E>,
    hooks: ResolvedHooks<A, E>,
    lifetime: RunnerLifetime,
    exit: Exit.Exit<A, E>,
    externallyInterrupted: boolean,
  ): Effect.Effect<void> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const disposedInterrupt =
          !lifetime.explicitCancel &&
          Exit.isFailure(exit) &&
          Cause.hasInterruptsOnly(exit.cause) &&
          (lifetime.disposed || DrainGuard.isScopeClosed(scope))
        const shouldReportInfra =
          !lifetime.explicitCancel &&
          ((Exit.isFailure(exit) && DrainGuard.hasUnhandledDefect(exit.cause)) ||
            externallyInterrupted ||
            disposedInterrupt)
        const infraCause: Cause.Cause<unknown> | undefined =
          Exit.isFailure(exit) && DrainGuard.hasUnhandledDefect(exit.cause)
            ? exit.cause
            : (externallyInterrupted || disposedInterrupt) && !lifetime.explicitCancel
              ? Exit.isFailure(exit)
                ? exit.cause
                : Cause.die(new Error("Runner interrupted without cancel"))
              : undefined

        type FinishAction =
          | { readonly _tag: "noop" }
          | { readonly _tag: "rearm" }
          | { readonly _tag: "done"; readonly idleNeeded: boolean }

        const action = yield* SynchronizedRef.modifyEffect<State<A, E>, FinishAction, never, never>(
          ref,
          Effect.fnUntraced(function* (st) {
            if (st._tag !== "Running" || st.run.id !== id) return [{ _tag: "noop" }, st] as const
            if (Exit.isSuccess(exit) && hooks.shouldReArm !== undefined && !isLifetimeRetiring(lifetime)) {
              let rearm = false
              const checkExit = yield* Effect.exit(DrainGuard.withRunnerHook(hooks.shouldReArm))
              if (Exit.isSuccess(checkExit)) rearm = checkExit.value
              if (Exit.isFailure(checkExit)) {
                const onReArmError = hooks.onReArmError
                if (onReArmError !== undefined) {
                  yield* runSafeHook(
                    Effect.suspend(() => onReArmError(checkExit.cause)),
                    "runner re-arm error hook failed",
                  )
                }
                yield* reportError(checkExit.cause, hooks)
              }
              if (
                rearm &&
                !lifetime.explicitCancel &&
                !isScanCancelled(lifetime)
              ) {
                if (lifetime.disposed || DrainGuard.isScopeClosed(scope)) {
                  const dropCause = Cause.die(new Error("Runner disposed before re-arm continuation"))
                  yield* reportError(dropCause, hooks)
                  yield* runSafeHook(hooks.onIdle, "runner idle hook failed", hooks.contextServices)
                  return [{ _tag: "done", idleNeeded: false }, { _tag: "Idle" }] as const
                }
                const nextId = next()
                const nextDone = yield* Deferred.make<A, E | Cancelled>()
                const nextFiberExit = yield* Effect.exit(spawnRun(nextId, nextDone, work, hooks, lifetime, true))
                if (Exit.isFailure(nextFiberExit)) {
                  yield* reportError(nextFiberExit.cause, hooks)
                  yield* runSafeHook(hooks.onIdle, "runner idle hook failed", hooks.contextServices)
                  return [{ _tag: "done", idleNeeded: false }, { _tag: "Idle" }] as const
                }
                const nextFiber = nextFiberExit.value
                const reArmScanCancelled = isScanCancelled(lifetime)
                if (
                  lifetime.explicitCancel ||
                  reArmScanCancelled ||
                  lifetime.disposed ||
                  DrainGuard.isScopeClosed(scope)
                ) {
                  if (reArmScanCancelled && !lifetime.disposed) lifetime.explicitCancel = true
                  nextFiber.revokeWork()
                  DrainGuard.interruptSafelyAsync(nextFiber.fiber)
                  if (lifetime.disposed || (!lifetime.explicitCancel && DrainGuard.isScopeClosed(scope))) {
                    Deferred.doneUnsafe(nextDone, Exit.die(new Error("Runner disposed during re-arm")))
                  }
                  if (lifetime.explicitCancel && !lifetime.disposed) {
                    Deferred.doneUnsafe(nextDone, Exit.fail(new Cancelled()))
                  }
                }
                const nextRun: RunHandle<A, E> = {
                  id: nextId,
                  done: nextDone,
                  fiber: nextFiber.fiber,
                  revokeWork: nextFiber.revokeWork,
                  hooks,
                  lifetime,
                }
                return [{ _tag: "rearm" }, { _tag: "Running", run: nextRun }] as const
              }
            }
            if (shouldReportInfra && infraCause !== undefined) {
              yield* reportError(infraCause, hooks)
            }
            yield* runSafeHook(hooks.onIdle, "runner idle hook failed", hooks.contextServices)
            return [{ _tag: "done", idleNeeded: false }, { _tag: "Idle" }] as const
          }),
        )

        if (action._tag === "rearm") {
          yield* complete(done, exit)
          return
        }
        if (action._tag === "noop" && shouldReportInfra && infraCause !== undefined) {
          yield* reportError(infraCause, hooks)
        }
        if (action._tag === "done") {
          if (
            (externallyInterrupted || disposedInterrupt) &&
            !lifetime.explicitCancel &&
            Exit.isFailure(exit) &&
            Cause.hasInterruptsOnly(exit.cause)
          ) {
            yield* failDoneSafely(done, exit.cause)
            return
          }
          yield* complete(done, exit)
        }
      }),
    )

  const spawnRun = (
    id: number,
    done: Deferred.Deferred<A, E | Cancelled>,
    work: Effect.Effect<A, E>,
    hooks: ResolvedHooks<A, E>,
    lifetime: RunnerLifetime,
    blockOnActiveScan = false,
  ): Effect.Effect<{ readonly fiber: Fiber.Fiber<A, E>; readonly revokeWork: (opts?: DrainGuard.RevokeOptions) => void }> =>
    Effect.gen(function* () {
      lifetime.inc()
      let revokeRef: (opts?: DrainGuard.RevokeOptions) => void = () => {}
      const fiber = yield* DrainGuard.forkSupervised(scope, lifetime, work, {
        canStart: () =>
          !lifetime.explicitCancel &&
          !lifetime.disposed &&
          !DrainGuard.isScopeClosed(scope) &&
          (!blockOnActiveScan || !isScanCancelled(lifetime)),
        contextServices: hooks.contextServices,
        onForked: (_f, revoke) => {
          revokeRef = revoke
        },
        onSettled: (exit, extInt) => finishRun(id, done, work, hooks, lifetime, exit, extInt),
        onRelease: () => lifetime.dec(),
      })
      return { fiber, revokeWork: (o) => revokeRef(o) }
    })

  const finishShell = (
    id: number,
    shellHooks: ResolvedHooks<A, E>,
    shellLifetime: RunnerLifetime,
    exit: Exit.Exit<A, E>,
    externallyInterrupted: boolean,
  ): Effect.Effect<void> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const shellDisposedInterrupt =
          !shellLifetime.explicitCancel &&
          Exit.isFailure(exit) &&
          Cause.hasInterruptsOnly(exit.cause) &&
          (shellLifetime.disposed || DrainGuard.isScopeClosed(scope))
        const infraCause: Cause.Cause<unknown> | undefined =
          !shellLifetime.explicitCancel &&
          ((Exit.isFailure(exit) && DrainGuard.hasUnhandledDefect(exit.cause)) ||
            externallyInterrupted ||
            shellDisposedInterrupt)
            ? Exit.isFailure(exit)
              ? exit.cause
              : Cause.die(new Error("Shell interrupted without cancel"))
            : undefined

        const shellAction = yield* SynchronizedRef.modifyEffect<State<A, E>, "handled" | "noop", never, never>(
          ref,
          Effect.fnUntraced(function* (st) {
            if (st._tag === "Shell" && st.shell.id === id) {
              if (infraCause !== undefined) yield* reportError(infraCause, shellHooks)
              yield* runSafeHook(shellHooks.onIdle, "runner shell idle hook failed", shellHooks.contextServices)
              return ["handled", { _tag: "Idle" }] as const
            }
            if (st._tag === "ShellThenRun" && st.shell.id === id) {
              if (infraCause !== undefined) yield* reportError(infraCause, shellHooks)
              const pending = st.run
              if (
                pending.hooks.isPreHandoffCancelled?.() === true ||
                pending.lifetime.explicitCancel ||
                isScanCancelled(pending.lifetime)
              ) {
                pending.lifetime.explicitCancel = true
                yield* runSafeHook(shellHooks.onIdle, "runner shell idle hook failed", shellHooks.contextServices)
                yield* Deferred.fail(pending.done, new Cancelled()).pipe(Effect.ignore)
                pending.lifetime.dec()
                return ["handled", { _tag: "Idle" }] as const
              }
              if (DrainGuard.isScopeClosed(scope) || pending.lifetime.disposed || shellLifetime.disposed) {
                const dropCause = Cause.die(new Error("Runner scope closed before pending run promotion"))
                yield* reportError(dropCause, pending.hooks)
                yield* runSafeHook(shellHooks.onIdle, "runner shell idle hook failed", shellHooks.contextServices)
                yield* failDoneSafely(pending.done, dropCause)
                pending.lifetime.dec()
                return ["handled", { _tag: "Idle" }] as const
              }
              // Zero-valley handoff: acquire successor lease BEFORE shell lifetime releases
              let leaseRes: AcquireLeaseResult
              let leaseErr: unknown
              let leaseThrew = false
              try {
                leaseRes = pending.hooks.acquireLease?.()
              } catch (err) {
                leaseThrew = true
                leaseErr = err
              }
              if (leaseThrew) {
                const dropCause = Cause.die(leaseErr)
                yield* reportError(dropCause, pending.hooks)
                yield* runSafeHook(shellHooks.onIdle, "runner shell idle hook failed", shellHooks.contextServices)
                yield* failDoneSafely(pending.done, dropCause)
                pending.lifetime.dec()
                return ["handled", { _tag: "Idle" }] as const
              }
              if (leaseRes === "shutting_down" || leaseRes === "busy") {
                const dropCause = Cause.die(
                  new Error(
                    leaseRes === "busy"
                      ? "Session busy on another runner before pending run promotion"
                      : "Activity shutting down before pending run promotion",
                  ),
                )
                yield* reportError(dropCause, pending.hooks)
                yield* runSafeHook(shellHooks.onIdle, "runner shell idle hook failed", shellHooks.contextServices)
                yield* failDoneSafely(pending.done, dropCause)
                pending.lifetime.dec()
                return ["handled", { _tag: "Idle" }] as const
              }
              if (leaseRes === "cancelled") {
                yield* runSafeHook(shellHooks.onIdle, "runner shell idle hook failed", shellHooks.contextServices)
                yield* Deferred.fail(pending.done, new Cancelled()).pipe(Effect.ignore)
                pending.lifetime.dec()
                return ["handled", { _tag: "Idle" }] as const
              }
              if (typeof leaseRes === "object" && leaseRes !== null) {
                pending.lifetime.attachLease(leaseRes)
              }
              if (
                pending.lifetime.explicitCancel ||
                isScanCancelled(pending.lifetime)
              ) {
                pending.lifetime.explicitCancel = true
                if (pending.lifetime.pendingShellLifetime !== undefined) {
                  DrainGuard.removeEdge(pending.lifetime, pending.lifetime.pendingShellLifetime)
                  pending.lifetime.pendingShellLifetime = undefined
                }
                yield* runSafeHook(shellHooks.onIdle, "runner shell idle hook failed", shellHooks.contextServices)
                yield* Deferred.fail(pending.done, new Cancelled()).pipe(Effect.ignore)
                pending.lifetime.dec()
                return ["handled", { _tag: "Idle" }] as const
              }
              pending.hooks.markHandedOff?.()
              if (pending.lifetime.pendingShellLifetime !== undefined) {
                DrainGuard.removeEdge(pending.lifetime, pending.lifetime.pendingShellLifetime)
                pending.lifetime.pendingShellLifetime = undefined
              }
              const spawnedExit = yield* Effect.exit(
                spawnRun(pending.id, pending.done, pending.work, pending.hooks, pending.lifetime, true),
              )
              pending.lifetime.dec()
              if (Exit.isFailure(spawnedExit)) {
                yield* reportError(spawnedExit.cause, pending.hooks)
                yield* runSafeHook(shellHooks.onIdle, "runner shell idle hook failed", shellHooks.contextServices)
                yield* failDoneSafely(pending.done, spawnedExit.cause)
                return ["handled", { _tag: "Idle" }] as const
              }
              const spawned = spawnedExit.value
              const pendingScanCancelled = isScanCancelled(pending.lifetime)
              if (
                pending.lifetime.explicitCancel ||
                pendingScanCancelled ||
                pending.lifetime.disposed ||
                DrainGuard.isScopeClosed(scope)
              ) {
                if (pendingScanCancelled && !pending.lifetime.disposed) pending.lifetime.explicitCancel = true
                spawned.revokeWork()
                DrainGuard.interruptSafelyAsync(spawned.fiber)
                if (pending.lifetime.disposed || (!pending.lifetime.explicitCancel && DrainGuard.isScopeClosed(scope))) {
                  Deferred.doneUnsafe(pending.done, Exit.die(new Error("Runner disposed during pending run promotion")))
                }
                if (pending.lifetime.explicitCancel && !pending.lifetime.disposed) {
                  Deferred.doneUnsafe(pending.done, Exit.fail(new Cancelled()))
                }
              }
              const nextRun: RunHandle<A, E> = {
                id: pending.id,
                done: pending.done,
                fiber: spawned.fiber,
                revokeWork: spawned.revokeWork,
                hooks: pending.hooks,
                lifetime: pending.lifetime,
              }
              return ["handled", { _tag: "Running", run: nextRun }] as const
            }
            return ["noop", st] as const
          }),
        )
        if (shellAction === "noop" && infraCause !== undefined) {
          yield* reportError(infraCause, shellHooks)
        }
      }),
    )

  const joinIfBusy: Runner<A, E>["joinIfBusy"] = (rawHooks) =>
    Effect.gen(function* () {
      yield* DrainGuard.assertNotInSqlTransaction("Runner.joinIfBusy")
      const hooks = resolveHooks(rawHooks)
      if (yield* DrainGuard.InRunnerHook) {
        if (hooks.onInterrupt !== undefined) return Option.some(yield* hooks.onInterrupt)
        return yield* Effect.interrupt
      }
      const sink = yield* TransferHoldSink
      let holdLt: RunnerLifetime | undefined
      let handed = false
      let released = false
      const releaseHold = (): void => {
        if (released || holdLt === undefined) return
        released = true
        const target = holdLt
        holdLt = undefined
        target.dec()
      }
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Acquire the transfer hold BEFORE awaiting acquiringGate so an acquiring runner
          // self-cancelling during onBusy -> async onIdle cannot drop active to 0 before handoff.
          if (sink !== undefined) {
            holdLt = grabPreSemaphoreHold()
          }
          return yield* restore(
            Effect.gen(function* () {
              while (state()._tag === "Idle" && acquiringEntries.size > 0) {
                const entry = acquiringEntries.values().next().value
                if (entry === undefined) break
                const res = yield* DrainGuard.runDrain(entry.lifetime, {
                  drain: Deferred.await(entry.gate),
                  onCycle: Effect.void,
                })
                if (!res.drained) {
                  if (hooks.onInterrupt !== undefined) return Option.some(yield* hooks.onInterrupt)
                  return yield* Effect.interrupt
                }
              }
              // Serialize with finishRun/finishShell/ensureRunning through ref so we never join a run
              // whose finishRun already decided not to re-arm and is committing Idle.
              type JoinSnapshot =
                | { readonly _tag: "cancelled" }
                | { readonly _tag: "interrupted" }
                | {
                    readonly _tag: "retiring"
                    readonly lifetime: RunnerLifetime
                    readonly fiber?: Fiber.Fiber<A, E>
                    readonly waitDone?: Deferred.Deferred<A, E | Cancelled>
                    readonly held: boolean
                  }
                | { readonly _tag: "state"; readonly st: State<A, E>; readonly shellHeld: boolean }
              const cur = yield* SynchronizedRef.modify(ref, (st): readonly [JoinSnapshot, State<A, E>] => {
                if (hooks.isPreHandoffCancelled?.() === true) return [{ _tag: "cancelled" }, st]
                if (st._tag === "Running") {
                  if (hooks.rejectBusyJoin?.() === true) return [{ _tag: "interrupted" }, st]
                  // Hook-triggered cancellation or an active cancel scan stamping this original lifetime
                  // leaves the slot Running while the worker retires; do not join a doomed deferred —
                  // wait for retirement outside ref while preserving transfer credit.
                  if (isLifetimeRetiring(st.run.lifetime)) {
                    if (sink !== undefined) {
                      if (holdLt !== st.run.lifetime) {
                        releaseHold()
                        released = false
                        holdLt = st.run.lifetime
                        holdLt.inc()
                      }
                      return [{ _tag: "retiring", lifetime: st.run.lifetime, fiber: st.run.fiber, held: true }, st]
                    }
                    return [{ _tag: "retiring", lifetime: st.run.lifetime, fiber: st.run.fiber, held: false }, st]
                  }
                  hooks.markHandedOff?.()
                  return [{ _tag: "state", st, shellHeld: false }, st]
                }
                if (st._tag === "ShellThenRun") {
                  if (st.run.lifetime.explicitCancel) {
                    st.run.lifetime.dec()
                    const nextSt: State<A, E> = { _tag: "Shell", shell: st.shell }
                    if (hooks.rejectBusyJoin?.() === true) return [{ _tag: "interrupted" }, nextSt]
                    if (sink !== undefined) {
                      if (holdLt !== st.shell.lifetime) {
                        releaseHold()
                        released = false
                        holdLt = st.shell.lifetime
                        holdLt.inc()
                      }
                      return [{ _tag: "state", st: nextSt, shellHeld: true }, nextSt]
                    }
                    return [{ _tag: "state", st: nextSt, shellHeld: false }, nextSt]
                  }
                  if (hooks.rejectBusyJoin?.() === true) return [{ _tag: "interrupted" }, st]
                  if (isLifetimeRetiring(st.run.lifetime)) {
                    // Retain the shell's credited lifetime across retirement and retry because the
                    // pending run has no activity lease until promotion.
                    if (sink !== undefined) {
                      if (holdLt !== st.shell.lifetime) {
                        releaseHold()
                        released = false
                        holdLt = st.shell.lifetime
                        holdLt.inc()
                      }
                      return [
                        { _tag: "retiring", lifetime: st.run.lifetime, waitDone: st.run.done, held: true },
                        st,
                      ]
                    }
                    return [{ _tag: "retiring", lifetime: st.run.lifetime, waitDone: st.run.done, held: false }, st]
                  }
                  hooks.markHandedOff?.()
                  return [{ _tag: "state", st, shellHeld: false }, st]
                }
                if (st._tag === "Shell") {
                  if (hooks.rejectBusyJoin?.() === true) return [{ _tag: "interrupted" }, st]
                  if (sink !== undefined) {
                    if (holdLt !== st.shell.lifetime) {
                      releaseHold()
                      released = false
                      holdLt = st.shell.lifetime
                      holdLt.inc()
                    }
                    return [{ _tag: "state", st, shellHeld: true }, st]
                  }
                  return [{ _tag: "state", st, shellHeld: false }, st]
                }
                if (st._tag === "Idle" && sink !== undefined && holdLt === undefined && liveLifetimes.size > 0) {
                  for (const lt of liveLifetimes) {
                    released = false
                    holdLt = lt
                    holdLt.inc()
                    break
                  }
                }
                return [{ _tag: "state", st, shellHeld: false }, st]
              })
              if (cur._tag === "cancelled") {
                releaseHold()
                return yield* Effect.interrupt
              }
              if (cur._tag === "interrupted") {
                releaseHold()
                if (hooks.onInterrupt !== undefined) return Option.some(yield* hooks.onInterrupt)
                return yield* Effect.interrupt
              }
              if (cur._tag === "retiring") {
                const waitEffect =
                  cur.fiber !== undefined
                    ? Fiber.await(cur.fiber).pipe(Effect.asVoid)
                    : cur.waitDone !== undefined
                      ? Deferred.await(cur.waitDone).pipe(Effect.ignore)
                      : Deferred.await(cur.lifetime.done)
                if (cur.held && sink !== undefined) {
                  const res = yield* DrainGuard.runDrain(cur.lifetime, {
                    drain: waitEffect,
                    onCycle: Effect.void,
                  })
                  if (!res.drained) {
                    releaseHold()
                    if (hooks.onInterrupt !== undefined) return Option.some(yield* hooks.onInterrupt)
                    return yield* Effect.interrupt
                  }
                  handed = true
                  sink(releaseHold)
                  return Option.none()
                }
                releaseHold()
                const res = yield* DrainGuard.runDrain(cur.lifetime, {
                  drain:
                    cur.waitDone !== undefined
                      ? Deferred.await(cur.waitDone).pipe(Effect.ignore)
                      : Deferred.await(cur.lifetime.done),
                  onCycle: Effect.void,
                })
                if (!res.drained) {
                  if (hooks.onInterrupt !== undefined) return Option.some(yield* hooks.onInterrupt)
                  return yield* Effect.interrupt
                }
                return Option.none()
              }
              if (cur.st._tag === "Running") {
                releaseHold()
                const res = yield* DrainGuard.runDrain(cur.st.run.lifetime, {
                  drain: awaitDone(cur.st.run.done, hooks.onInterrupt),
                  onCycle: hooks.onInterrupt ?? Effect.interrupt,
                })
                return Option.some(res.value)
              }
              if (cur.st._tag === "ShellThenRun") {
                releaseHold()
                const res = yield* DrainGuard.runDrain(cur.st.run.lifetime, {
                  drain: awaitDone(cur.st.run.done, hooks.onInterrupt),
                  onCycle: hooks.onInterrupt ?? Effect.interrupt,
                })
                return Option.some(res.value)
              }
              if (cur.st._tag === "Shell") {
                const shell = cur.st.shell
                if (cur.shellHeld && sink !== undefined) {
                  const res = yield* DrainGuard.runDrain(shell.lifetime, {
                    drain: Fiber.await(shell.fiber),
                    onCycle: Effect.void,
                  })
                  if (!res.drained) {
                    releaseHold()
                    if (hooks.onInterrupt !== undefined) return Option.some(yield* hooks.onInterrupt)
                    return yield* Effect.interrupt
                  }
                  handed = true
                  sink(releaseHold)
                  return Option.none()
                }
                const res = yield* DrainGuard.runDrain(shell.lifetime, {
                  drain: Deferred.await(shell.lifetime.done),
                  onCycle: Effect.void,
                })
                if (!res.drained) {
                  if (hooks.onInterrupt !== undefined) return Option.some(yield* hooks.onInterrupt)
                  return yield* Effect.interrupt
                }
                return Option.none()
              }
              if (sink !== undefined && holdLt !== undefined) {
                handed = true
                sink(releaseHold)
              }
              return Option.none()
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (!handed) releaseHold()
              }),
            ),
          )
        }),
      )
    })

  const ensureRunning: Runner<A, E>["ensureRunning"] = (work, rawHooks) =>
    Effect.gen(function* () {
      yield* DrainGuard.assertNotInSqlTransaction("Runner.ensureRunning")
      const hooks = resolveHooks(rawHooks)
      if (yield* DrainGuard.InRunnerHook) {
        if (hooks.onInterrupt !== undefined) return yield* hooks.onInterrupt
        return yield* Effect.interrupt
      }
      const callerInInterruptCleanup = yield* DrainGuard.CallerInInterruptCleanup
      const enclosingOwner = yield* DrainGuard.ActiveDrainOwner
      const isDerivedNow = (): boolean =>
        callerInInterruptCleanup ||
        enclosingOwner?.isExplicitlyCancelled?.() === true ||
        enclosingOwner?.isDerivedFromCancel?.() === true
      const creatorSessionID = DrainGuard.inheritCreatorSessionID(enclosingOwner, opts?.ownerSessionID)
      const originJobToken = DrainGuard.inheritOriginJobToken(enclosingOwner)

      type EnsureStep =
        | { readonly _tag: "cancelled" }
        | { readonly _tag: "interrupted" }
        | { readonly _tag: "disposed" }
        | { readonly _tag: "busyElsewhere" }
        | {
            readonly _tag: "waitRetiring"
            readonly lifetime: RunnerLifetime
            readonly fiber?: Fiber.Fiber<A, E>
            readonly waitDone?: Deferred.Deferred<A, E | Cancelled>
          }
        | { readonly _tag: "join"; readonly done: Deferred.Deferred<A, E | Cancelled>; readonly lifetime: RunnerLifetime }

      const transferHolds: Array<() => void> = []
      const releaseTransferHolds = (): void => {
        for (const fn of transferHolds.splice(0, transferHolds.length)) {
          try {
            fn()
          } catch {}
        }
      }

      const acquireOnce = (): Effect.Effect<EnsureStep> => {
        let localEntry: AcquiringEntry | undefined
        const releaseAcquiring = (): void => {
          if (localEntry === undefined) return
          const entry = localEntry
          localEntry = undefined
          acquiringEntries.delete(entry)
          if (acquiringLifetime === entry.lifetime) {
            acquiringLifetime = undefined
            acquiringTag = undefined
          }
          Deferred.doneUnsafe(entry.gate, Exit.void)
          const untrack = entry.untrackPending
          entry.untrackPending = undefined
          untrack?.()
          notifySettledEmpty()
        }

        return Effect.uninterruptible(
          Effect.gen(function* () {
            const localPreHold = grabPreSemaphoreHold()
            let localPreHoldReleased = false
            const releaseLocalPreHold = (): void => {
              if (localPreHoldReleased || localPreHold === undefined) return
              localPreHoldReleased = true
              localPreHold.dec()
            }
            return yield* SynchronizedRef.modifyEffect<State<A, E>, EnsureStep, never, never>(
              ref,
              Effect.fnUntraced(function* (st) {
                if (hooks.isPreHandoffCancelled?.() === true) return [{ _tag: "cancelled" }, st] as const
                if (st._tag === "Running") {
                  if (hooks.rejectBusyJoin?.() === true) return [{ _tag: "interrupted" }, st] as const
                  if (isLifetimeRetiring(st.run.lifetime)) {
                    st.run.lifetime.inc()
                    let holdReleased = false
                    const releaseHold = (): void => {
                      if (holdReleased) return
                      holdReleased = true
                      st.run.lifetime.dec()
                    }
                    releaseTransferHolds()
                    transferHolds.push(releaseHold)
                    return [{ _tag: "waitRetiring", lifetime: st.run.lifetime, fiber: st.run.fiber }, st] as const
                  }
                  hooks.markHandedOff?.()
                  return [{ _tag: "join", done: st.run.done, lifetime: st.run.lifetime }, st] as const
                }
                if (st._tag === "ShellThenRun") {
                  if (hooks.rejectBusyJoin?.() === true) return [{ _tag: "interrupted" }, st] as const
                  if (st.run.lifetime.explicitCancel) {
                    st.run.lifetime.dec()
                    const done = yield* Deferred.make<A, E | Cancelled>()
                    const id = next()
                    const pendingLt = makeLifetime(
                      isDerivedNow(),
                      creatorSessionID,
                      originJobToken,
                      enclosingOwner,
                      hooks.targetSessions,
                    )
                    pendingLt.inc()
                    pendingLt.pendingShellLifetime = st.shell.lifetime
                    DrainGuard.addEdge(pendingLt, st.shell.lifetime)
                    hooks.markHandedOff?.()
                    const pending: PendingHandle<A, E> = { id, done, work, hooks, lifetime: pendingLt }
                    return [
                      { _tag: "join", done, lifetime: pendingLt },
                      { _tag: "ShellThenRun", shell: st.shell, run: pending },
                    ] as const
                  }
                  if (isLifetimeRetiring(st.run.lifetime)) {
                    // Retain the shell's credited lifetime across retirement and retry because the
                    // pending run has no activity lease until promotion.
                    st.shell.lifetime.inc()
                    let holdReleased = false
                    const releaseHold = (): void => {
                      if (holdReleased) return
                      holdReleased = true
                      st.shell.lifetime.dec()
                    }
                    releaseTransferHolds()
                    transferHolds.push(releaseHold)
                    return [{ _tag: "waitRetiring", lifetime: st.run.lifetime, waitDone: st.run.done }, st] as const
                  }
                  hooks.markHandedOff?.()
                  return [{ _tag: "join", done: st.run.done, lifetime: st.run.lifetime }, st] as const
                }
                if (st._tag === "Shell") {
                  if (hooks.rejectBusyJoin?.() === true) return [{ _tag: "interrupted" }, st] as const
                  const done = yield* Deferred.make<A, E | Cancelled>()
                  const id = next()
                  const pendingLt = makeLifetime(
                    isDerivedNow(),
                    creatorSessionID,
                    originJobToken,
                    enclosingOwner,
                    hooks.targetSessions,
                  )
                  pendingLt.inc()
                  pendingLt.pendingShellLifetime = st.shell.lifetime
                  DrainGuard.addEdge(pendingLt, st.shell.lifetime)
                  hooks.markHandedOff?.()
                  const pending: PendingHandle<A, E> = { id, done, work, hooks, lifetime: pendingLt }
                  return [
                    { _tag: "join", done, lifetime: pendingLt },
                    { _tag: "ShellThenRun", shell: st.shell, run: pending },
                  ] as const
                }
                if (DrainGuard.isScopeClosed(scope)) {
                  return [{ _tag: "cancelled" }, st] as const
                }
                if (hooks.rejectIdleStart?.() === true) {
                  return [{ _tag: "interrupted" }, st] as const
                }
                const lt = makeLifetime(
                  isDerivedNow(),
                  creatorSessionID,
                  originJobToken,
                  enclosingOwner,
                  hooks.targetSessions,
                )
                lt.inc()
                const entry: AcquiringEntry = {
                  gate: Deferred.makeUnsafe<void>(),
                  owner: { kind: "runner" },
                  lifetime: lt,
                  tag: "Running",
                }
                localEntry = entry
                acquiringEntries.add(entry)
                acquiringLifetime = lt
                acquiringTag = "Running"
                let leaseRes: AcquireLeaseResult
                try {
                  leaseRes = hooks.acquireLease?.()
                } catch (err) {
                  releaseAcquiring()
                  lt.dec()
                  throw err
                }
                if (leaseRes === "busy") {
                  releaseAcquiring()
                  lt.dec()
                  if (hooks.rejectBusyJoin?.() === true) return [{ _tag: "interrupted" }, st] as const
                  return [{ _tag: "busyElsewhere" }, st] as const
                }
                if (leaseRes === "cancelled" || leaseRes === "shutting_down") {
                  releaseAcquiring()
                  lt.dec()
                  return [{ _tag: "cancelled" }, st] as const
                }
                if (typeof leaseRes === "object" && leaseRes !== null) {
                  lt.attachLease(leaseRes)
                }
                const done = Deferred.makeUnsafe<A, E | Cancelled>()
                const id = next()
                const started = yield* Effect.exit(
                  Effect.gen(function* () {
                    hooks.markHandedOff?.()
                    if (lt.disposed) {
                      yield* runSafeHook(hooks.onIdle, "runner idle hook failed", hooks.contextServices)
                      return "disposed" as const
                    }
                    if (lt.explicitCancel) {
                      yield* runSafeHook(hooks.onIdle, "runner idle hook failed", hooks.contextServices)
                      return "cancelled" as const
                    }
                    yield* runSafeHook(hooks.onBusy, "runner busy hook failed", hooks.contextServices)
                    if (lt.disposed) {
                      yield* runSafeHook(hooks.onIdle, "runner idle hook failed", hooks.contextServices)
                      return "disposed" as const
                    }
                    if (lt.explicitCancel) {
                      yield* runSafeHook(hooks.onIdle, "runner idle hook failed", hooks.contextServices)
                      return "cancelled" as const
                    }
                    return yield* spawnRun(id, done, work, hooks, lt)
                  }),
                )
                if (Exit.isFailure(started)) {
                  releaseAcquiring()
                  lt.dec()
                  return yield* Exit.failCause(started.cause)
                }
                if (started.value === "disposed") {
                  releaseAcquiring()
                  lt.dec()
                  return [{ _tag: "disposed" }, st] as const
                }
                if (started.value === "cancelled") {
                  releaseAcquiring()
                  lt.dec()
                  return [{ _tag: "interrupted" }, st] as const
                }
                lt.dec()
                const spawned = started.value
                if (lt.disposed) {
                  spawned.revokeWork()
                  DrainGuard.interruptSafelyAsync(spawned.fiber)
                  Deferred.doneUnsafe(done, Exit.die(new Error("Runner disposed during acquisition")))
                }
                if (lt.explicitCancel && !lt.disposed) {
                  spawned.revokeWork()
                  DrainGuard.interruptSafelyAsync(spawned.fiber)
                  Deferred.doneUnsafe(done, Exit.fail(new Cancelled()))
                }
                const run: RunHandle<A, E> = {
                  id,
                  done,
                  fiber: spawned.fiber,
                  revokeWork: spawned.revokeWork,
                  hooks,
                  lifetime: lt,
                }
                if (acquiringLifetime === lt) {
                  acquiringLifetime = undefined
                  acquiringTag = undefined
                }
                return [{ _tag: "join", done, lifetime: lt }, { _tag: "Running", run }] as const
              }),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  releaseAcquiring()
                  releaseLocalPreHold()
                }),
              ),
            )
          }),
        )
      }

      return yield* Effect.gen(function* () {
        while (true) {
          const step = yield* acquireOnce()
          if (step._tag === "cancelled") {
            return yield* Effect.interrupt
          }
          if (step._tag === "disposed") {
            releaseTransferHolds()
            return yield* Effect.die(new Error("Runner disposed during acquisition"))
          }
          if (step._tag === "interrupted") {
            releaseTransferHolds()
            if (hooks.onInterrupt !== undefined) return yield* hooks.onInterrupt
            return yield* Effect.interrupt
          }
          if (step._tag === "waitRetiring") {
            const res = yield* DrainGuard.runDrain(step.lifetime, {
              drain:
                step.fiber !== undefined
                  ? Fiber.await(step.fiber).pipe(Effect.asVoid)
                  : step.waitDone !== undefined
                    ? Deferred.await(step.waitDone).pipe(Effect.ignore)
                    : Deferred.await(step.lifetime.done),
              onCycle: Effect.void,
            })
            if (!res.drained) {
              releaseTransferHolds()
              if (hooks.onInterrupt !== undefined) return yield* hooks.onInterrupt
              return yield* Effect.interrupt
            }
            yield* Effect.yieldNow
            continue
          }
          if (step._tag === "busyElsewhere") {
            // Another runner currently holds an active lease; release any stale prior transfer holds
            // before awaiting the current busy owner so cancelled lifetimes never block.
            releaseTransferHolds()
            const joined =
              hooks.onBusyElsewhere !== undefined
                ? yield* hooks.onBusyElsewhere().pipe(
                    Effect.provideService(TransferHoldSink, (release) => {
                      transferHolds.push(release)
                    }),
                  )
                : Option.none<A>()
            if (Option.isSome(joined)) {
              releaseTransferHolds()
              return joined.value
            }
            yield* Effect.yieldNow
            continue
          }
          // Successor lease is now acquired and committed: release any foreign-shell transfer holds before awaiting done
          releaseTransferHolds()
          const drained = yield* DrainGuard.runDrain(step.lifetime, {
            drain: awaitDone(step.done, hooks.onInterrupt),
            onCycle: hooks.onInterrupt ?? Effect.interrupt,
          })
          return drained.value
        }
      }).pipe(Effect.ensuring(Effect.sync(releaseTransferHolds)))
    })

  const startShell: Runner<A, E>["startShell"] = (work, ready, rawHooks) =>
    Effect.gen(function* () {
      yield* DrainGuard.assertNotInSqlTransaction("Runner.startShell")
      const hooks = resolveHooks(rawHooks)
      if (yield* DrainGuard.InRunnerHook) {
        if (hooks.onInterrupt !== undefined) return yield* hooks.onInterrupt
        return yield* Effect.interrupt
      }
      const callerInInterruptCleanup = yield* DrainGuard.CallerInInterruptCleanup
      const enclosingOwner = yield* DrainGuard.ActiveDrainOwner
      const isDerivedNow = (): boolean =>
        callerInInterruptCleanup ||
        enclosingOwner?.isExplicitlyCancelled?.() === true ||
        enclosingOwner?.isDerivedFromCancel?.() === true
      const creatorSessionID = DrainGuard.inheritCreatorSessionID(enclosingOwner, opts?.ownerSessionID)
      const originJobToken = DrainGuard.inheritOriginJobToken(enclosingOwner)

      type ShellStep =
        | { readonly _tag: "busy" }
        | { readonly _tag: "cancelled" }
        | { readonly _tag: "interrupted" }
        | { readonly _tag: "disposed" }
        | { readonly _tag: "started"; readonly shell: ShellHandle<A, E> }

      let localEntry: AcquiringEntry | undefined
      const releaseAcquiring = (): void => {
        if (localEntry === undefined) return
        const entry = localEntry
        localEntry = undefined
        acquiringEntries.delete(entry)
        if (acquiringLifetime === entry.lifetime) {
          acquiringLifetime = undefined
          acquiringTag = undefined
        }
        Deferred.doneUnsafe(entry.gate, Exit.void)
        const untrack = entry.untrackPending
        entry.untrackPending = undefined
        untrack?.()
        notifySettledEmpty()
      }

      // Single uninterruptibleMask spans pre-semaphore hold, acquisition, state commit, and
      // interrupt-cleanup installation so successor shells never dip active to 0 across async
      // onIdle and interrupting the caller during async onBusy always triggers cancelInterruptedShell.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const localPreHold = grabPreSemaphoreHold()
          let localPreHoldReleased = false
          const releaseLocalPreHold = (): void => {
            if (localPreHoldReleased || localPreHold === undefined) return
            localPreHoldReleased = true
            localPreHold.dec()
          }
          const step = yield* SynchronizedRef.modifyEffect<State<A, E>, ShellStep, never, never>(
            ref,
            Effect.fnUntraced(function* (st) {
              if (st._tag !== "Idle") return [{ _tag: "busy" }, st] as const
              if (hooks.isPreHandoffCancelled?.() === true || DrainGuard.isScopeClosed(scope)) {
                return [{ _tag: "cancelled" }, st] as const
              }
              if (hooks.rejectIdleStart?.() === true) {
                return [{ _tag: "interrupted" }, st] as const
              }
              const lt = makeLifetime(
                isDerivedNow(),
                creatorSessionID,
                originJobToken,
                enclosingOwner,
                hooks.targetSessions,
              )
              lt.inc()
              const entry: AcquiringEntry = {
                gate: Deferred.makeUnsafe<void>(),
                owner: { kind: "runner" },
                lifetime: lt,
                tag: "Shell",
              }
              localEntry = entry
              acquiringEntries.add(entry)
              acquiringLifetime = lt
              acquiringTag = "Shell"
              let leaseRes: AcquireLeaseResult
              try {
                leaseRes = hooks.acquireLease?.()
              } catch (err) {
                releaseAcquiring()
                lt.dec()
                throw err
              }
              if (leaseRes === "busy") {
                releaseAcquiring()
                lt.dec()
                return [{ _tag: "busy" }, st] as const
              }
              if (leaseRes === "cancelled" || leaseRes === "shutting_down") {
                releaseAcquiring()
                lt.dec()
                return [{ _tag: "cancelled" }, st] as const
              }
              if (typeof leaseRes === "object" && leaseRes !== null) {
                lt.attachLease(leaseRes)
              }
              const id = next()
              const cancelled = Deferred.makeUnsafe<void>()
              let revokeRef: (opts?: DrainGuard.RevokeOptions) => void = () => {}
              const started = yield* Effect.exit(
                Effect.gen(function* () {
                  hooks.markHandedOff?.()
                  if (lt.disposed) {
                    yield* runSafeHook(hooks.onIdle, "runner shell idle hook failed", hooks.contextServices)
                    return "disposed" as const
                  }
                  if (lt.explicitCancel) {
                    yield* runSafeHook(hooks.onIdle, "runner shell idle hook failed", hooks.contextServices)
                    return "cancelled" as const
                  }
                  yield* runSafeHook(hooks.onBusy, "runner shell busy hook failed", hooks.contextServices)
                  if (lt.disposed) {
                    yield* runSafeHook(hooks.onIdle, "runner shell idle hook failed", hooks.contextServices)
                    return "disposed" as const
                  }
                  if (lt.explicitCancel) {
                    yield* runSafeHook(hooks.onIdle, "runner shell idle hook failed", hooks.contextServices)
                    return "cancelled" as const
                  }
                  return yield* DrainGuard.forkSupervised(scope, lt, work, {
                    canStart: () => !lt.explicitCancel && !lt.disposed && !DrainGuard.isScopeClosed(scope),
                    contextServices: hooks.contextServices,
                    onForked: (_f, revoke) => {
                      revokeRef = revoke
                    },
                    onSettled: (exit, extInt) => finishShell(id, hooks, lt, exit, extInt),
                    onRelease: () => lt.dec(),
                  })
                }),
              )
              if (Exit.isFailure(started)) {
                releaseAcquiring()
                lt.dec()
                return yield* Exit.failCause(started.cause)
              }
              if (started.value === "disposed") {
                releaseAcquiring()
                lt.dec()
                return [{ _tag: "disposed" }, st] as const
              }
              if (started.value === "cancelled") {
                releaseAcquiring()
                lt.dec()
                return [{ _tag: "interrupted" }, st] as const
              }
              const shellHandle: ShellHandle<A, E> = {
                id,
                cancelled,
                ready,
                fiber: started.value,
                revokeWork: (o) => revokeRef(o),
                hooks,
                lifetime: lt,
              }
              if (lt.explicitCancel || lt.disposed) {
                if (lt.explicitCancel) Deferred.doneUnsafe(cancelled, Exit.void)
                revokeRef()
                DrainGuard.interruptSafelyAsync(started.value)
              }
              if (acquiringLifetime === lt) {
                acquiringLifetime = undefined
                acquiringTag = undefined
              }
              return [{ _tag: "started", shell: shellHandle }, { _tag: "Shell", shell: shellHandle }] as const
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                releaseAcquiring()
                releaseLocalPreHold()
              }),
            ),
          )

          if (step._tag === "busy") return yield* Effect.fail(new Busy())
          if (step._tag === "cancelled") return yield* Effect.interrupt
          if (step._tag === "disposed") return yield* Effect.die(new Error("Runner shell disposed during acquisition"))
          if (step._tag === "interrupted") {
            if (hooks.onInterrupt !== undefined) return yield* hooks.onInterrupt
            return yield* Effect.die(new Cancelled())
          }

          const shell = step.shell
          const cancelInterruptedShell = Effect.uninterruptible(
            Effect.gen(function* () {
              const matched = yield* SynchronizedRef.modify(
                ref,
                (st): readonly ["none" | "shell" | "queued", State<A, E>] => {
                  if (st._tag === "Shell" && st.shell.id === shell.id) {
                    st.shell.lifetime.explicitCancel = true
                    st.shell.lifetime.inc()
                    return ["shell", { _tag: "Idle" }]
                  }
                  if (st._tag === "ShellThenRun" && st.shell.id === shell.id) {
                    if (st.run.lifetime.explicitCancel) {
                      st.run.lifetime.dec()
                      st.shell.lifetime.explicitCancel = true
                      st.shell.lifetime.inc()
                      return ["shell", { _tag: "Idle" }]
                    }
                    st.shell.lifetime.explicitCancel = true
                    return ["queued", st]
                  }
                  return ["none", st]
                },
              )
              if (matched === "none") return
              if (matched === "queued") {
                yield* DrainGuard.runDrain(shell.lifetime, {
                  drain: stopShell(shell, true),
                  onCycle: Effect.sync(() => {
                    Deferred.doneUnsafe(shell.cancelled, Exit.void)
                    shell.revokeWork()
                    DrainGuard.interruptSafelyAsync(shell.fiber)
                  }),
                })
                return
              }
              let holdReleased = false
              const releaseHold = (): void => {
                if (holdReleased) return
                holdReleased = true
                shell.lifetime.dec()
              }
              yield* Effect.gen(function* () {
                const d = yield* DrainGuard.runDrain(shell.lifetime, {
                  drain: Effect.gen(function* () {
                    yield* stopShell(shell, true)
                    yield* idleIfCurrent(shell.hooks)
                    releaseHold()
                    yield* Deferred.await(shell.lifetime.done)
                  }),
                  onCycle: Effect.sync(() => {
                    Deferred.doneUnsafe(shell.cancelled, Exit.void)
                    shell.revokeWork()
                    DrainGuard.interruptSafelyAsync(shell.fiber)
                  }),
                })
                if (!d.drained) yield* idleIfCurrent(shell.hooks)
              }).pipe(Effect.ensuring(Effect.sync(releaseHold)))
            }),
          )

          const drained = yield* restore(
            DrainGuard.runDrain(shell.lifetime, {
              drain: Fiber.await(shell.fiber),
              onCycle: Effect.succeed<Exit.Exit<A, E> | undefined>(undefined),
            }),
          ).pipe(Effect.onInterrupt(() => cancelInterruptedShell))
          if (!drained.drained || drained.value === undefined) {
            if (!shell.lifetime.explicitCancel && (shell.lifetime.disposed || DrainGuard.isScopeClosed(scope))) {
              return yield* Effect.die(new Error("Runner shell disposed during execution"))
            }
            if (hooks.onInterrupt !== undefined) return yield* restore(hooks.onInterrupt)
            return yield* Effect.die(new Cancelled())
          }
          const exit = drained.value
          if (Exit.isSuccess(exit)) return exit.value
          const explicitlyCancelled = shell.lifetime.explicitCancel || (yield* Deferred.isDone(shell.cancelled))
          if (!explicitlyCancelled && (shell.lifetime.disposed || DrainGuard.isScopeClosed(scope))) {
            return yield* Effect.die(
              new Error(`Runner shell interrupted without cancel: ${safeCausePretty(exit.cause)}`),
            )
          }
          if (
            explicitlyCancelled &&
            (Cause.hasInterruptsOnly(exit.cause) || (Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)))
          ) {
            if (hooks.onInterrupt !== undefined) return yield* restore(hooks.onInterrupt)
            return yield* Effect.die(new Cancelled())
          }
          if (!explicitlyCancelled && Cause.hasInterruptsOnly(exit.cause)) {
            if (DrainGuard.hasExternalInterrupt(exit.cause, shell.fiber.id)) {
              return yield* Effect.die(
                new Error(`Runner shell interrupted without cancel: ${safeCausePretty(exit.cause)}`),
              )
            }
            if (hooks.onInterrupt !== undefined) return yield* restore(hooks.onInterrupt)
            return yield* Effect.die(new Cancelled())
          }
          return yield* Exit.failCause(exit.cause)
        }),
      )
    })

  const cancelMatching: Runner<A, E>["cancelMatching"] = (predicate, cancelOpts) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        yield* DrainGuard.assertNotInSqlTransaction("Runner.cancel")
        const deferSelfClose = (lt: RunnerLifetime): void => {
          if (cancelOpts?.onDeferredSelfClose === undefined || Deferred.isDoneUnsafe(lt.done)) return
          cancelOpts.onDeferredSelfClose(lt, () => Deferred.await(lt.done))
        }
        // For hook-cancelled pending runs behind an independent shell in ShellThenRun, pop the
        // cancelled pending slot outside InRunnerHook so ownership settles without awaiting the shell.
        const deferPendingClose = (pendingLt: RunnerLifetime): void => {
          if (cancelOpts?.onDeferredSelfClose === undefined || Deferred.isDoneUnsafe(pendingLt.done)) return
          cancelOpts.onDeferredSelfClose(pendingLt, () =>
            Effect.uninterruptible(
              SynchronizedRef.modify(ref, (st): readonly [boolean, State<A, E>] => {
                if (st._tag === "ShellThenRun" && st.run.lifetime === pendingLt && st.run.lifetime.explicitCancel) {
                  st.run.lifetime.dec()
                  return [true, { _tag: "Shell", shell: st.shell }]
                }
                return [false, st]
              }).pipe(Effect.andThen(Deferred.await(pendingLt.done))),
            ),
          )
        }
        // Runner hooks hold a runner SynchronizedRef permit, so any cancellation executed inside
        // any runner hook (same-runner or cross-runner) stays strictly nonblocking to guarantee
        // deadlock freedom across concurrent hooks. Every hook branch is idempotent so repeated
        // cancel rescans converge immediately; hook-cancelled ShellThenRun pending runs are
        // cleaned up lazily by finishShell, ensureRunning, joinIfBusy, or non-hook cancelMatching.
        if (yield* DrainGuard.InRunnerHook) {
          const markDetachedHook = (excludeA?: RunnerLifetime, excludeB?: RunnerLifetime): boolean => {
            let any = false
            for (const lt of liveLifetimes) {
              if (lt === excludeA || lt === excludeB) continue
              if (!predicate(metaOf(lt))) continue
              deferSelfClose(lt)
              if (!lt.explicitCancel) {
                lt.explicitCancel = true
                any = true
              }
            }
            return any
          }
          const cur = state()
          if (cur._tag === "Idle") {
            if (acquiringLifetime !== undefined && predicate(metaOf(acquiringLifetime))) {
              deferSelfClose(acquiringLifetime)
              if (!acquiringLifetime.explicitCancel) {
                acquiringLifetime.explicitCancel = true
                markDetachedHook(acquiringLifetime)
                return { tag: acquiringTag ?? "Running", progressed: true }
              }
            }
            return { tag: "Idle", progressed: markDetachedHook() }
          }
          if (cur._tag === "Running") {
            const detachedMarked = markDetachedHook(cur.run.lifetime)
            if (!predicate(metaOf(cur.run.lifetime))) {
              return { tag: "Idle", progressed: detachedMarked }
            }
            deferSelfClose(cur.run.lifetime)
            if (cur.run.lifetime.explicitCancel) {
              return { tag: "Idle", progressed: detachedMarked }
            }
            cur.run.lifetime.explicitCancel = true
            cur.run.revokeWork()
            DrainGuard.interruptSafelyAsync(cur.run.fiber)
            Deferred.doneUnsafe(cur.run.done, Exit.fail(new Cancelled()))
            return { tag: "Running", progressed: true }
          }
          if (cur._tag === "Shell") {
            const detachedMarked = markDetachedHook(cur.shell.lifetime)
            if (!predicate(metaOf(cur.shell.lifetime))) {
              return { tag: "Idle", progressed: detachedMarked }
            }
            deferSelfClose(cur.shell.lifetime)
            if (cur.shell.lifetime.explicitCancel) {
              return { tag: "Idle", progressed: detachedMarked }
            }
            cur.shell.lifetime.explicitCancel = true
            Deferred.doneUnsafe(cur.shell.cancelled, Exit.void)
            cur.shell.revokeWork()
            DrainGuard.interruptSafelyAsync(cur.shell.fiber)
            return { tag: "Shell", progressed: true }
          }
          const detachedMarked = markDetachedHook(cur.shell.lifetime, cur.run.lifetime)
          const shellPred = predicate(metaOf(cur.shell.lifetime))
          const runPred = predicate(metaOf(cur.run.lifetime))
          if (shellPred) deferSelfClose(cur.shell.lifetime)
          if (runPred) deferPendingClose(cur.run.lifetime)
          const shellMatches = !cur.shell.lifetime.explicitCancel && shellPred
          const runMatches = !cur.run.lifetime.explicitCancel && runPred
          if (!shellMatches && !runMatches) return { tag: "Idle", progressed: detachedMarked }
          if (shellMatches) {
            cur.shell.lifetime.explicitCancel = true
            Deferred.doneUnsafe(cur.shell.cancelled, Exit.void)
            cur.shell.revokeWork()
            DrainGuard.interruptSafelyAsync(cur.shell.fiber)
          }
          if (runMatches) {
            cur.run.lifetime.explicitCancel = true
            Deferred.doneUnsafe(cur.run.done, Exit.fail(new Cancelled()))
          }
          return { tag: "ShellThenRun", progressed: true }
        }

        type CancelAction =
          | { readonly _tag: "skip" }
          | { readonly _tag: "idle"; readonly remaining: ReadonlyArray<RunnerLifetime> }
          | {
              readonly _tag: "running"
              readonly run: RunHandle<A, E>
              readonly detached: ReadonlyArray<RunnerLifetime>
            }
          | {
              readonly _tag: "shell"
              readonly shell: ShellHandle<A, E>
              readonly detached: ReadonlyArray<RunnerLifetime>
            }
          | {
              readonly _tag: "pendingOnly"
              readonly run: PendingHandle<A, E>
              readonly detached: ReadonlyArray<RunnerLifetime>
            }
          | {
              readonly _tag: "shellOnly"
              readonly shell: ShellHandle<A, E>
              readonly wasExplicitCancel: boolean
              readonly detached: ReadonlyArray<RunnerLifetime>
            }
          | {
              readonly _tag: "shellThenRun"
              readonly shell: ShellHandle<A, E>
              readonly run: PendingHandle<A, E>
              readonly detached: ReadonlyArray<RunnerLifetime>
            }

        const drainDetached = (detached: ReadonlyArray<RunnerLifetime>): Effect.Effect<boolean> =>
          Effect.gen(function* () {
            let anyDrained = false
            for (const lt of detached) {
              const r = yield* DrainGuard.runDrain(lt, {
                drain: Deferred.await(lt.done),
                onCycle: Effect.void,
              })
              if (r.drained) anyDrained = true
              if (!r.drained) deferSelfClose(lt)
            }
            return anyDrained
          })

        // Atomically evaluate per-slot cancellation eligibility, mark explicitCancel, snapshot any
        // detached matching liveLifetimes, and acquire lifetime hold before swapping to Idle so a
        // finishing worker cannot release the last credit before idleIfCurrent executes and
        // independent replacement shells survive without hiding detached matching lifetimes.
        const action = yield* SynchronizedRef.modify(ref, (st): readonly [CancelAction, State<A, E>] => {
          const collectDetachedMatching = (
            excludeA?: RunnerLifetime,
            excludeB?: RunnerLifetime,
          ): ReadonlyArray<RunnerLifetime> => {
            const remaining = [...liveLifetimes].filter(
              (lt) => lt !== excludeA && lt !== excludeB && predicate(metaOf(lt)),
            )
            for (const lt of remaining) lt.explicitCancel = true
            return remaining
          }
          if (st._tag === "Idle") {
            const remaining = collectDetachedMatching()
            return [{ _tag: "idle", remaining }, st]
          }
          if (st._tag === "Running") {
            const detached = collectDetachedMatching(st.run.lifetime)
            if (!predicate(metaOf(st.run.lifetime))) {
              return [detached.length > 0 ? { _tag: "idle", remaining: detached } : { _tag: "skip" }, st]
            }
            st.run.lifetime.explicitCancel = true
            st.run.lifetime.inc()
            return [{ _tag: "running", run: st.run, detached }, { _tag: "Idle" }]
          }
          if (st._tag === "Shell") {
            const detached = collectDetachedMatching(st.shell.lifetime)
            if (!predicate(metaOf(st.shell.lifetime))) {
              return [detached.length > 0 ? { _tag: "idle", remaining: detached } : { _tag: "skip" }, st]
            }
            st.shell.lifetime.explicitCancel = true
            st.shell.lifetime.inc()
            return [{ _tag: "shell", shell: st.shell, detached }, { _tag: "Idle" }]
          }
          if (st.run.lifetime.explicitCancel) {
            st.run.lifetime.dec()
            const detached = collectDetachedMatching(st.shell.lifetime)
            if (!predicate(metaOf(st.shell.lifetime))) {
              return [
                detached.length > 0 ? { _tag: "idle", remaining: detached } : { _tag: "skip" },
                { _tag: "Shell", shell: st.shell },
              ]
            }
            st.shell.lifetime.explicitCancel = true
            st.shell.lifetime.inc()
            return [{ _tag: "shell", shell: st.shell, detached }, { _tag: "Idle" }]
          }
          const detached = collectDetachedMatching(st.shell.lifetime, st.run.lifetime)
          const shellMatches = predicate(metaOf(st.shell.lifetime))
          const runMatches = predicate(metaOf(st.run.lifetime))
          if (!shellMatches && !runMatches) {
            return [detached.length > 0 ? { _tag: "idle", remaining: detached } : { _tag: "skip" }, st]
          }
          if (!shellMatches && runMatches) {
            st.run.lifetime.explicitCancel = true
            return [{ _tag: "pendingOnly", run: st.run, detached }, { _tag: "Shell", shell: st.shell }]
          }
          if (shellMatches && !runMatches) {
            const wasExplicitCancel = st.shell.lifetime.explicitCancel
            st.shell.lifetime.explicitCancel = true
            return [{ _tag: "shellOnly", shell: st.shell, wasExplicitCancel, detached }, st]
          }
          st.shell.lifetime.explicitCancel = true
          st.run.lifetime.explicitCancel = true
          st.shell.lifetime.inc()
          return [{ _tag: "shellThenRun", shell: st.shell, run: st.run, detached }, { _tag: "Idle" }]
        })

        if (action._tag === "skip") return { tag: "Idle", progressed: false }

        if (action._tag === "idle") {
          if (action.remaining.length === 0) return { tag: "Idle", progressed: false }
          const anyDrained = yield* drainDetached(action.remaining)
          return { tag: "Idle", progressed: anyDrained }
        }

        if (action._tag === "pendingOnly") {
          yield* Deferred.fail(action.run.done, new Cancelled()).pipe(Effect.ignore)
          action.run.lifetime.dec()
          if (action.detached.length > 0) yield* drainDetached(action.detached)
          return { tag: "ShellThenRun", progressed: true }
        }

        if (action._tag === "shellOnly") {
          const drained = yield* DrainGuard.runDrain(action.shell.lifetime, {
            drain: Effect.gen(function* () {
              yield* stopShell(action.shell, true)
              yield* Deferred.await(action.shell.lifetime.done)
            }),
            onCycle: Effect.sync(() => {
              Deferred.doneUnsafe(action.shell.cancelled, Exit.void)
              action.shell.revokeWork()
              DrainGuard.interruptSafelyAsync(action.shell.fiber)
            }),
          })
          const detachedDrained = action.detached.length > 0 ? yield* drainDetached(action.detached) : false
          if (!drained.drained) deferSelfClose(action.shell.lifetime)
          if (!drained.drained && action.wasExplicitCancel) {
            return { tag: "Idle", progressed: detachedDrained }
          }
          return { tag: "ShellThenRun", progressed: true }
        }

        if (action._tag === "running") {
          let holdReleased = false
          const releaseHold = (): void => {
            if (holdReleased) return
            holdReleased = true
            action.run.lifetime.dec()
          }
          action.run.revokeWork()
          return yield* Effect.gen(function* () {
            const drained = yield* DrainGuard.runDrain(action.run.lifetime, {
              drain: Effect.gen(function* () {
                yield* DrainGuard.interruptSafely(action.run.fiber)
                yield* idleIfCurrent(action.run.hooks)
                yield* Deferred.fail(action.run.done, new Cancelled()).pipe(Effect.ignore)
                releaseHold()
                yield* Deferred.await(action.run.lifetime.done)
              }),
              onCycle: Effect.sync(() => {
                DrainGuard.interruptSafelyAsync(action.run.fiber)
                Deferred.doneUnsafe(action.run.done, Exit.fail(new Cancelled()))
              }),
            })
            if (!drained.drained) {
              yield* idleIfCurrent(action.run.hooks)
              deferSelfClose(action.run.lifetime)
            }
            if (action.detached.length > 0) yield* drainDetached(action.detached)
            return { tag: "Running" as const, progressed: true }
          }).pipe(Effect.ensuring(Effect.sync(releaseHold)))
        }

        if (action._tag === "shell") {
          let holdReleased = false
          const releaseHold = (): void => {
            if (holdReleased) return
            holdReleased = true
            action.shell.lifetime.dec()
          }
          return yield* Effect.gen(function* () {
            const drained = yield* DrainGuard.runDrain(action.shell.lifetime, {
              drain: Effect.gen(function* () {
                yield* stopShell(action.shell, true)
                yield* idleIfCurrent(action.shell.hooks)
                releaseHold()
                yield* Deferred.await(action.shell.lifetime.done)
              }),
              onCycle: Effect.sync(() => {
                Deferred.doneUnsafe(action.shell.cancelled, Exit.void)
                action.shell.revokeWork()
                DrainGuard.interruptSafelyAsync(action.shell.fiber)
              }),
            })
            if (!drained.drained) {
              yield* idleIfCurrent(action.shell.hooks)
              deferSelfClose(action.shell.lifetime)
            }
            if (action.detached.length > 0) yield* drainDetached(action.detached)
            return { tag: "Shell" as const, progressed: true }
          }).pipe(Effect.ensuring(Effect.sync(releaseHold)))
        }

        // ShellThenRun: retain pending -> shell waiting edge until shell stops & pending settles
        let holdReleased = false
        const releaseHold = (): void => {
          if (holdReleased) return
          holdReleased = true
          action.shell.lifetime.dec()
        }
        return yield* Effect.gen(function* () {
          const drained = yield* DrainGuard.runDrain(action.shell.lifetime, {
            drain: Effect.gen(function* () {
              yield* stopShell(action.shell, true)
              yield* idleIfCurrent(action.shell.hooks)
              yield* Deferred.fail(action.run.done, new Cancelled()).pipe(Effect.ignore)
              action.run.lifetime.dec()
              releaseHold()
              yield* Deferred.await(action.shell.lifetime.done)
            }),
            onCycle: Effect.sync(() => {
              Deferred.doneUnsafe(action.shell.cancelled, Exit.void)
              action.shell.revokeWork()
              DrainGuard.interruptSafelyAsync(action.shell.fiber)
              Deferred.doneUnsafe(action.run.done, Exit.fail(new Cancelled()))
              action.run.lifetime.dec()
            }),
          })
          if (!drained.drained) {
            yield* idleIfCurrent(action.shell.hooks)
            deferSelfClose(action.shell.lifetime)
          }
          if (action.detached.length > 0) yield* drainDetached(action.detached)
          return { tag: "ShellThenRun" as const, progressed: true }
        }).pipe(Effect.ensuring(Effect.sync(releaseHold)))
      }),
    )

  const cancelDetailed: Runner<A, E>["cancelDetailed"] = cancelMatching(() => true)

  const cancel: Runner<A, E>["cancel"] = cancelDetailed.pipe(Effect.map((r) => r.tag))

  const notifyPendingDrain = (lt: RunnerLifetime): void => {
    if (Deferred.isDoneUnsafe(lt.done) || lt.untrackPending !== undefined) return
    const untrack = opts?.onPendingDrain?.(lt, lt.done)
    if (typeof untrack === "function") {
      if (Deferred.isDoneUnsafe(lt.done)) {
        untrack()
        return
      }
      lt.untrackPending = untrack
    }
  }

  const notifyPendingAcquiring = (entry: AcquiringEntry): void => {
    if (Deferred.isDoneUnsafe(entry.gate) || entry.untrackPending !== undefined) return
    const untrack = opts?.onPendingDrain?.(entry.owner, entry.gate)
    if (typeof untrack === "function") {
      if (Deferred.isDoneUnsafe(entry.gate)) {
        untrack()
        return
      }
      entry.untrackPending = untrack
    }
  }

  const markDisposing: Runner<A, E>["markDisposing"] = () => {
    for (const lt of liveLifetimes) lt.disposed = true
    for (const entry of acquiringEntries) entry.lifetime.disposed = true
    if (acquiringLifetime !== undefined) acquiringLifetime.disposed = true
    const cur = state()
    if (cur._tag === "Running") cur.run.lifetime.disposed = true
    if (cur._tag === "Shell") cur.shell.lifetime.disposed = true
    if (cur._tag === "ShellThenRun") {
      cur.shell.lifetime.disposed = true
      cur.run.lifetime.disposed = true
    }
  }

  const drainLive: Runner<A, E>["drainLive"] = Effect.uninterruptible(
    Effect.gen(function* () {
      while (true) {
        const lts = [...liveLifetimes]
        const acq = [...acquiringEntries]
        if (lts.length === 0 && acq.length === 0) return
        let anyDrained = false
        for (const lt of lts) {
          lt.disposed = true
          const res = yield* DrainGuard.runDrain(lt, {
            drain: Deferred.await(lt.done),
            onCycle: Effect.sync(() => {
              notifyPendingDrain(lt)
            }),
          })
          if (res.drained) anyDrained = true
        }
        for (const entry of acq) {
          entry.lifetime.disposed = true
          const res = yield* DrainGuard.runDrain(entry.owner, {
            drain: Deferred.await(entry.gate),
            onCycle: Effect.sync(() => {
              notifyPendingAcquiring(entry)
            }),
          })
          if (res.drained) anyDrained = true
        }
        if (!anyDrained) return
      }
    }),
  )

  return {
    get state() {
      return state()
    },
    get busy() {
      return state()._tag !== "Idle" || acquiringEntries.size > 0
    },
    get hasLiveWork() {
      return state()._tag !== "Idle" || acquiringEntries.size > 0 || liveLifetimes.size > 0
    },
    get isDerivedFromCancel() {
      const cur = state()
      if (cur._tag === "Running") return cur.run.lifetime.derivedFromCancel
      if (cur._tag === "Shell") return cur.shell.lifetime.derivedFromCancel
      if (cur._tag === "ShellThenRun") {
        return (
          cur.shell.lifetime.derivedFromCancel ||
          (!cur.run.lifetime.explicitCancel && cur.run.lifetime.derivedFromCancel)
        )
      }
      return false
    },
    get creatorSessionID() {
      const cur = state()
      if (cur._tag === "Running") return cur.run.lifetime.creatorSessionID
      if (cur._tag === "Shell") return cur.shell.lifetime.creatorSessionID
      if (cur._tag === "ShellThenRun") {
        return (
          (cur.run.lifetime.explicitCancel ? undefined : cur.run.lifetime.creatorSessionID) ??
          cur.shell.lifetime.creatorSessionID
        )
      }
      return undefined
    },
    get originJobToken() {
      const cur = state()
      if (cur._tag === "Running") return cur.run.lifetime.originJobToken
      if (cur._tag === "Shell") return cur.shell.lifetime.originJobToken
      if (cur._tag === "ShellThenRun") {
        return (
          (cur.run.lifetime.explicitCancel ? undefined : cur.run.lifetime.originJobToken) ??
          cur.shell.lifetime.originJobToken
        )
      }
      return undefined
    },
    joinIfBusy,
    ensureRunning,
    startShell,
    cancel,
    cancelDetailed,
    cancelMatching,
    snapshotLifetimeTokens: () => {
      const tokens = new Set<object>(liveLifetimes)
      if (acquiringLifetime !== undefined) tokens.add(acquiringLifetime)
      for (const entry of acquiringEntries) {
        if (liveLifetimes.has(entry.lifetime) || entry.lifetime === acquiringLifetime) {
          tokens.add(entry.lifetime)
        }
      }
      const cur = state()
      if (cur._tag === "Running") tokens.add(cur.run.lifetime)
      if (cur._tag === "Shell") tokens.add(cur.shell.lifetime)
      if (cur._tag === "ShellThenRun") {
        tokens.add(cur.shell.lifetime)
        tokens.add(cur.run.lifetime)
      }
      return tokens
    },
    markDisposing,
    drainLive,
  }
}

export * as Runner from "./runner"
