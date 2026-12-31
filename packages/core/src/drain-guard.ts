export * as DrainGuard from "./drain-guard"

import { Cause, Context, Deferred, Effect, Exit, Fiber, Option, Scheduler, Schema, Scope, Stream } from "effect"

export interface DrainOwner {
  readonly kind?: "job" | "delivery" | "admission" | "runner"
  readonly token?: object
  readonly isExplicitlyCancelled?: () => boolean
  readonly isDerivedFromCancel?: () => boolean
  readonly ownerSessionID?: string
  readonly creatorSessionID?: string
  readonly originJobToken?: object
  readonly cancelOriginTokens?: ReadonlySet<object>
}

export interface RevokeOptions {
  readonly onlyIfNotEntered?: boolean
  readonly fiberId?: number
}

export class SyncChannelOverflowError extends Schema.TaggedErrorClass<SyncChannelOverflowError>()(
  "SyncChannelOverflow",
  {
    capacity: Schema.Int,
  },
) {}

export interface SyncChannel<A, E = never> {
  readonly offer: (item: A) => void
  readonly end: () => void
  readonly take: Effect.Effect<Option.Option<A>, E>
  readonly toStream: () => Stream.Stream<A, E>
}

export type DrainResult<A, B = undefined> =
  | { readonly drained: true; readonly value: A }
  | { readonly drained: false; readonly value: B }

export const ActiveDrainOwner = Context.Reference<DrainOwner | undefined>("@opencode/ActiveDrainOwner", {
  defaultValue: () => undefined,
})

export const CallerInInterruptCleanup = Context.Reference<boolean>("@opencode/CallerInInterruptCleanup", {
  defaultValue: () => false,
})

export const isCallerDerivedFromCancel: Effect.Effect<boolean> = Effect.gen(function* () {
  if (yield* CallerInInterruptCleanup) return true
  const owner = yield* ActiveDrainOwner
  return owner?.isExplicitlyCancelled?.() === true || owner?.isDerivedFromCancel?.() === true
})

export function inheritCreatorSessionID(
  caller: DrainOwner | undefined,
  targetSessionID: string | undefined,
): string | undefined {
  if (caller === undefined) return undefined
  if (caller.ownerSessionID !== undefined && caller.ownerSessionID !== targetSessionID) {
    return caller.ownerSessionID
  }
  return caller.creatorSessionID
}

export function inheritOriginJobToken(caller: DrainOwner | undefined): object | undefined {
  return caller?.originJobToken
}

const DEFAULT_CANCEL_DOMAIN = Symbol("@opencode/DefaultCancelDomain")

const activeCancelScans = new Map<
  object,
  { readonly domainToken: string | symbol; readonly stamped: Set<object>; readonly targets: Set<string> }
>()
const activeCancelTargetScansByDomain = new Map<string | symbol, Map<string, Set<object>>>()
const stampedCancelOrigins = new WeakMap<object, Set<object>>()

export function registerCancelScan(
  scanToken: object,
  domainToken: string | symbol = DEFAULT_CANCEL_DOMAIN,
): () => void {
  const entry = { domainToken, stamped: new Set<object>(), targets: new Set<string>() }
  activeCancelScans.set(scanToken, entry)
  let released = false
  return () => {
    if (released) return
    released = true
    activeCancelScans.delete(scanToken)
    for (const ownerToken of entry.stamped) {
      const set = stampedCancelOrigins.get(ownerToken)
      if (set === undefined) continue
      set.delete(scanToken)
      if (set.size === 0) stampedCancelOrigins.delete(ownerToken)
    }
    entry.stamped.clear()
    const domainTargets = activeCancelTargetScansByDomain.get(entry.domainToken)
    if (domainTargets !== undefined) {
      for (const sessionID of entry.targets) {
        const scans = domainTargets.get(sessionID)
        if (scans === undefined) continue
        scans.delete(scanToken)
        if (scans.size === 0) domainTargets.delete(sessionID)
      }
      if (domainTargets.size === 0) activeCancelTargetScansByDomain.delete(entry.domainToken)
    }
    entry.targets.clear()
  }
}

export function addCancelScanTarget(scanToken: object, sessionID: string): void {
  const entry = activeCancelScans.get(scanToken)
  if (entry === undefined) return
  entry.targets.add(sessionID)
  let domainTargets = activeCancelTargetScansByDomain.get(entry.domainToken)
  if (domainTargets === undefined) {
    domainTargets = new Map()
    activeCancelTargetScansByDomain.set(entry.domainToken, domainTargets)
  }
  let scans = domainTargets.get(sessionID)
  if (scans === undefined) {
    scans = new Set()
    domainTargets.set(sessionID, scans)
  }
  scans.add(scanToken)
}

export function stampCancelOrigin(ownerToken: object, scanToken: object): void {
  const entry = activeCancelScans.get(scanToken)
  if (entry === undefined) return
  let set = stampedCancelOrigins.get(ownerToken)
  if (set === undefined) {
    set = new Set()
    stampedCancelOrigins.set(ownerToken, set)
  }
  set.add(scanToken)
  entry.stamped.add(ownerToken)
}

export function inheritCancelOriginTokens(caller: DrainOwner | undefined): ReadonlySet<object> | undefined {
  if (caller === undefined || activeCancelScans.size === 0) return undefined
  let out: Set<object> | undefined
  const addActive = (tokens: ReadonlySet<object> | undefined): void => {
    if (tokens === undefined) return
    for (const tok of tokens) {
      if (!activeCancelScans.has(tok)) continue
      if (out === undefined) out = new Set()
      out.add(tok)
    }
  }
  addActive(caller.cancelOriginTokens)
  addActive(stampedCancelOrigins.get(caller))
  if (caller.token !== undefined && caller.token !== caller) {
    addActive(stampedCancelOrigins.get(caller.token))
  }
  return out
}

export function hasCancelOrigin(
  ownerToken: object | undefined,
  inherited: ReadonlySet<object> | undefined,
  scanToken: object,
): boolean {
  if (inherited?.has(scanToken) === true) return true
  if (ownerToken !== undefined && stampedCancelOrigins.get(ownerToken)?.has(scanToken) === true) return true
  return false
}

export function hasAnyActiveCancelScan(
  ownerToken: object | undefined,
  inherited: ReadonlySet<object> | undefined,
): boolean {
  if (activeCancelScans.size === 0) return false
  if (inherited !== undefined) {
    for (const tok of inherited) {
      if (activeCancelScans.has(tok)) return true
    }
  }
  if (ownerToken !== undefined) {
    const stamped = stampedCancelOrigins.get(ownerToken)
    if (stamped !== undefined) {
      for (const tok of stamped) {
        if (activeCancelScans.has(tok)) return true
      }
    }
  }
  return false
}

export function hasActiveCancelScanForTargets(
  ownerToken: object | undefined,
  inherited: ReadonlySet<object> | undefined,
  targetSessions: ReadonlyArray<string> | undefined,
  domainToken: string | symbol = DEFAULT_CANCEL_DOMAIN,
): boolean {
  if (activeCancelScans.size === 0) return false
  if (targetSessions === undefined || targetSessions.length === 0) {
    if (inherited !== undefined) {
      for (const tok of inherited) {
        const entry = activeCancelScans.get(tok)
        if (entry !== undefined && entry.domainToken === domainToken) return true
      }
    }
    if (ownerToken !== undefined) {
      const stamped = stampedCancelOrigins.get(ownerToken)
      if (stamped !== undefined) {
        for (const tok of stamped) {
          const entry = activeCancelScans.get(tok)
          if (entry !== undefined && entry.domainToken === domainToken) return true
        }
      }
    }
    return false
  }
  const domainTargets = activeCancelTargetScansByDomain.get(domainToken)
  if (domainTargets === undefined || domainTargets.size === 0) return false
  for (const sid of targetSessions) {
    const scans = domainTargets.get(sid)
    if (scans === undefined) continue
    for (const scanToken of scans) {
      if (hasCancelOrigin(ownerToken, inherited, scanToken)) return true
    }
  }
  return false
}

export function isCancelDerivedForActiveScan(
  targetSessions: ReadonlyArray<string>,
  ownerToken: object | undefined,
  inherited: ReadonlySet<object> | undefined,
  derivedFromCancel: boolean,
  creatorSessionID: string | undefined,
  domainToken: string | symbol = DEFAULT_CANCEL_DOMAIN,
): boolean {
  const domainTargets = activeCancelTargetScansByDomain.get(domainToken)
  if (domainTargets === undefined || domainTargets.size === 0) return false
  const creatorScans = creatorSessionID !== undefined ? domainTargets.get(creatorSessionID) : undefined
  for (const sid of targetSessions) {
    const scans = domainTargets.get(sid)
    if (scans === undefined) continue
    if (derivedFromCancel) return true
    if (creatorScans !== undefined && creatorSessionID !== sid) {
      for (const scanToken of scans) {
        if (creatorScans.has(scanToken)) return true
      }
    }
    for (const scanToken of scans) {
      if (hasCancelOrigin(ownerToken, inherited, scanToken)) return true
    }
  }
  if (creatorScans !== undefined) {
    if (derivedFromCancel) return true
    for (const scanToken of creatorScans) {
      if (hasCancelOrigin(ownerToken, inherited, scanToken)) return true
    }
  }
  return false
}

export const InRunnerHook = Context.Reference<boolean>("@opencode/InRunnerHook", {
  defaultValue: () => false,
})

export const SQL_TX_PREFIX = "effect/sql/SqlClient/TransactionConnection/"

type SqlTxToken = {
  readonly txKey: string
  active: boolean
}

const ActiveSqlTxTokens = Context.Reference<ReadonlyArray<SqlTxToken>>("@opencode/ActiveSqlTxTokens", {
  defaultValue: () => [],
})

const waiting = new Map<object, Map<object, number>>()
const handledBusinessErrors = new WeakSet<object>()
const sqlTxTokenByValue = new WeakMap<object, SqlTxToken>()

export function withRunnerHook<A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.provideService(eff, InRunnerHook, true)
}

export function isInRunnerHookSync(fiber: Fiber.Fiber<unknown, unknown>): boolean {
  return Context.getReferenceUnsafe(fiber.context, InRunnerHook)
}

export const isInRunnerHook: Effect.Effect<boolean> = InRunnerHook

export function hasExternalInterrupt(cause: Cause.Cause<unknown>, selfFiberId?: number): boolean {
  return cause.reasons.some(
    (r) => Cause.isInterruptReason(r) && (selfFiberId === undefined || r.fiberId !== selfFiberId),
  )
}

export function markHandledBusinessError(err: unknown): void {
  if (typeof err === "object" && err !== null) handledBusinessErrors.add(err)
}

function isHandledBusinessReason(reason: Cause.Reason<unknown>): boolean {
  if (Cause.isDieReason(reason)) {
    return typeof reason.defect === "object" && reason.defect !== null && handledBusinessErrors.has(reason.defect)
  }
  if (Cause.isFailReason(reason)) {
    return typeof reason.error === "object" && reason.error !== null && handledBusinessErrors.has(reason.error)
  }
  return false
}

export function hasUnhandledDefect(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some((r) => Cause.isDieReason(r) && !isHandledBusinessReason(r))
}

export function hasUnhandledFailureOrDefect(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some((r) => (Cause.isDieReason(r) || Cause.isFailReason(r)) && !isHandledBusinessReason(r))
}

export function isScopeClosed(scope: Scope.Scope): boolean {
  return scope.state._tag === "Closed"
}

export function trackSqlTransaction<A, E, R>(
  txKey: string,
  runTx: (
    bindBody: <A2, E2, R2>(body: Effect.Effect<A2, E2, R2>) => Effect.Effect<A2, E2, R2>,
  ) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.withFiber((fiber) => {
    const existingTokens = Context.getReferenceUnsafe(fiber.context, ActiveSqlTxTokens)
    const activeTokenForKey = existingTokens.find((t) => t.txKey === txKey && t.active)
    const hasTxKey = fiber.context.mapUnsafe.has(txKey)
    if (activeTokenForKey !== undefined && hasTxKey) {
      return runTx((body) =>
        Effect.withFiber((bodyFiber) => {
          const val = bodyFiber.context.mapUnsafe.get(txKey)
          if (typeof val === "object" && val !== null) sqlTxTokenByValue.set(val, activeTokenForKey)
          return body
        }),
      )
    }
    const token: SqlTxToken = { txKey, active: true }
    const nextTokens = [...existingTokens.filter((t) => t.active), token]
    const txEffect = runTx((body) =>
      Effect.withFiber((bodyFiber) => {
        const val = bodyFiber.context.mapUnsafe.get(txKey)
        if (typeof val === "object" && val !== null) sqlTxTokenByValue.set(val, token)
        return Effect.provideService(body, ActiveSqlTxTokens, nextTokens)
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          token.active = false
        }),
      ),
    )
    if (!hasTxKey) return txEffect
    return Effect.updateContext(txEffect, (ctx: Context.Context<never>) => {
      const map = new Map(ctx.mapUnsafe)
      map.delete(txKey)
      return Context.makeUnsafe<R>(map)
    })
  })
}

export function hasAmbientSqlTransactionSync(fiber: Fiber.Fiber<unknown, unknown>): boolean {
  for (const [key, val] of fiber.context.mapUnsafe) {
    if (!key.startsWith(SQL_TX_PREFIX)) continue
    if (typeof val === "object" && val !== null) {
      const tracked = sqlTxTokenByValue.get(val)
      if (tracked !== undefined) {
        if (tracked.active) return true
        continue
      }
    }
    return true
  }
  const tokens = Context.getReferenceUnsafe(fiber.context, ActiveSqlTxTokens)
  return tokens.some((t) => t.active)
}

export const hasAmbientSqlTransaction: Effect.Effect<boolean> = Effect.withFiber((fiber) =>
  Effect.sync(() => hasAmbientSqlTransactionSync(fiber)),
)

export function assertNotInSqlTransaction(operation: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (yield* hasAmbientSqlTransaction) {
      return yield* Effect.die(new Error(`${operation} cannot run inside an active SQLite transaction`))
    }
  })
}

const detachedClearedContextKeys = new Set<string>()

export function clearContextKeyInDetached(key: string): void {
  detachedClearedContextKeys.add(key)
}

function buildCleanMap(
  ctx: Context.Context<never>,
  owner: DrainOwner | undefined,
  preventYield: boolean,
  contextServices?: ReadonlyArray<readonly [string, unknown]>,
): Map<string, unknown> {
  const nextMap = new Map<string, unknown>()
  for (const [k, v] of ctx.mapUnsafe) {
    if (k.startsWith(SQL_TX_PREFIX) || detachedClearedContextKeys.has(k)) continue
    nextMap.set(k, v)
  }
  nextMap.set(InRunnerHook.key, false)
  nextMap.set(CallerInInterruptCleanup.key, false)
  nextMap.set(ActiveDrainOwner.key, owner)
  nextMap.set(Scheduler.PreventSchedulerYield.key, preventYield)
  if (contextServices !== undefined) {
    for (const [key, value] of contextServices) {
      nextMap.set(key, value)
    }
  }
  return nextMap
}

export function withCleanContext<A, E, R>(
  eff: Effect.Effect<A, E, R>,
  opts?: { readonly preventYield?: boolean },
): Effect.Effect<A, E, R> {
  const preventYield = opts?.preventYield ?? false
  return Effect.withFiber((fiber) => {
    const activeTokens = Context.getReferenceUnsafe(fiber.context, ActiveSqlTxTokens).filter((t) => t.active)
    const fallbackTokens: SqlTxToken[] = []
    for (const [key, val] of fiber.context.mapUnsafe) {
      if (!key.startsWith(SQL_TX_PREFIX)) continue
      if (typeof val === "object" && val !== null) {
        const tracked = sqlTxTokenByValue.get(val)
        if (tracked !== undefined) {
          if (tracked.active && !activeTokens.includes(tracked)) activeTokens.push(tracked)
          continue
        }
      }
      fallbackTokens.push({ txKey: key, active: true })
    }
    const combined = fallbackTokens.length === 0 ? activeTokens : [...activeTokens, ...fallbackTokens]
    const cleaned: Effect.Effect<A, E, R> = Effect.updateContext(eff, (ctx: Context.Context<never>) => {
      const map = buildCleanMap(ctx, undefined, preventYield)
      if (combined.length > 0) map.set(ActiveSqlTxTokens.key, combined)
      if (combined.length === 0) map.delete(ActiveSqlTxTokens.key)
      return Context.makeUnsafe<R>(map)
    })
    if (fallbackTokens.length === 0) return cleaned
    return cleaned.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const t of fallbackTokens) t.active = false
        }),
      ),
    )
  })
}

export function withDetachedOwner<A, E, R>(
  owner: DrainOwner | undefined,
  eff: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.updateContext(eff, (ctx: Context.Context<never>) => {
    const map = buildCleanMap(ctx, owner, false)
    map.delete(ActiveSqlTxTokens.key)
    return Context.makeUnsafe<R>(map)
  })
}

export interface InitiatorContext {
  readonly activeDrainOwner: DrainOwner | undefined
  readonly inRunnerHook: boolean
  readonly sqlTxTokens: ReadonlyArray<SqlTxToken>
  readonly hasFallbackSqlTx: boolean
}

export function captureCurrentInitiatorContext(): InitiatorContext | undefined {
  const fiber = Fiber.getCurrent()
  if (fiber === undefined) return undefined
  const activeDrainOwner = Context.getReferenceUnsafe(fiber.context, ActiveDrainOwner)
  const inRunnerHook = Context.getReferenceUnsafe(fiber.context, InRunnerHook)
  const activeTokens = Context.getReferenceUnsafe(fiber.context, ActiveSqlTxTokens).filter((t) => t.active)
  let hasFallbackSqlTx = false
  for (const [key, val] of fiber.context.mapUnsafe) {
    if (!key.startsWith(SQL_TX_PREFIX)) continue
    if (typeof val === "object" && val !== null) {
      const tracked = sqlTxTokenByValue.get(val)
      if (tracked !== undefined) {
        if (tracked.active && !activeTokens.includes(tracked)) activeTokens.push(tracked)
        continue
      }
    }
    hasFallbackSqlTx = true
  }
  if (activeDrainOwner === undefined && !inRunnerHook && activeTokens.length === 0 && !hasFallbackSqlTx) {
    return undefined
  }
  return { activeDrainOwner, inRunnerHook, sqlTxTokens: activeTokens, hasFallbackSqlTx }
}

export function provideInitiatorContext<A, E, R>(
  initiator: InitiatorContext | undefined,
  eff: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  if (initiator === undefined) return eff
  const fallbackToken: SqlTxToken | undefined = initiator.hasFallbackSqlTx
    ? { txKey: `${SQL_TX_PREFIX}initiator`, active: true }
    : undefined
  const tokens = fallbackToken !== undefined ? [...initiator.sqlTxTokens, fallbackToken] : initiator.sqlTxTokens
  const provided = Effect.updateContext(eff, (ctx: Context.Context<never>) => {
    const map = new Map(ctx.mapUnsafe)
    if (initiator.activeDrainOwner !== undefined) map.set(ActiveDrainOwner.key, initiator.activeDrainOwner)
    if (initiator.inRunnerHook) map.set(InRunnerHook.key, true)
    if (tokens.length > 0) map.set(ActiveSqlTxTokens.key, tokens)
    return Context.makeUnsafe<R>(map)
  })
  if (fallbackToken === undefined) return provided
  return provided.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        fallbackToken.active = false
      }),
    ),
  )
}

export function wouldCycle(waiter: object | undefined, target: object): boolean {
  if (waiter === undefined) return false
  if (waiter === target) return true
  const visited = new Set<object>([target])
  const stack: object[] = [target]
  while (stack.length > 0) {
    const cur = stack.pop()!
    const nexts = waiting.get(cur)
    if (nexts === undefined) continue
    for (const next of nexts.keys()) {
      if (next === waiter) return true
      if (visited.has(next)) continue
      visited.add(next)
      stack.push(next)
    }
  }
  return false
}

export function addEdge(from: object, to: object): void {
  const targets = waiting.get(from)
  if (targets !== undefined) {
    targets.set(to, (targets.get(to) ?? 0) + 1)
    return
  }
  waiting.set(from, new Map([[to, 1]]))
}

export function removeEdge(from: object, to: object): void {
  const targets = waiting.get(from)
  if (targets === undefined) return
  const next = (targets.get(to) ?? 0) - 1
  if (next > 0) {
    targets.set(to, next)
    return
  }
  targets.delete(to)
  if (targets.size === 0) waiting.delete(from)
}

export function hasEdge(from: object, to: object): boolean {
  return (waiting.get(from)?.get(to) ?? 0) > 0
}

export function diagnostics(): { readonly waitingEdgeCount: number } {
  let count = 0
  for (const targets of waiting.values()) {
    for (const n of targets.values()) count += n
  }
  return { waitingEdgeCount: count }
}

export function interruptSafely(fiber: Fiber.Fiber<unknown, unknown>): Effect.Effect<void> {
  return Effect.withFiber((parent) => {
    if (fiber.pollUnsafe() !== undefined) return Effect.void
    if (fiber === parent) return Fiber.interrupt(fiber)
    // Schedule interruption onto fiber's dispatcher instead of invoking interruptUnsafe
    // synchronously: if fiber woke parent synchronously via Deferred.doneUnsafe, re-entering
    // fiber.runLoop before its Sync evaluation unwinds corrupts fiber._stack on async yields.
    interruptSafelyAsync(fiber, parent.id)
    return Fiber.await(fiber).pipe(Effect.asVoid)
  }).pipe(
    Effect.provideService(CallerInInterruptCleanup, true),
    Effect.catchCause(() => Effect.void),
  )
}

export function interruptSafelyAsync(
  fiber: Fiber.Fiber<unknown, unknown>,
  fiberId?: number,
  shouldInterrupt?: () => boolean,
): void {
  if (fiber.pollUnsafe() !== undefined) return
  if (shouldInterrupt !== undefined && !shouldInterrupt()) return
  fiber.currentDispatcher.scheduleTask(() => {
    if (shouldInterrupt !== undefined && !shouldInterrupt()) return
    if (fiber.pollUnsafe() === undefined) fiber.interruptUnsafe(fiberId)
  }, 0)
}

export function runDrain<A, E, B = undefined, E2 = never>(
  target: object,
  opts: {
    readonly drain: Effect.Effect<A, E>
    readonly onCycle: Effect.Effect<B, E2>
  },
): Effect.Effect<DrainResult<A, B>, E | E2> {
  type Acquired = { readonly cyclic: true } | { readonly cyclic: false; readonly waiter: DrainOwner | undefined }
  return Effect.uninterruptibleMask((restore) =>
    Effect.withFiber((callerFiber) =>
      Effect.acquireUseRelease(
        Effect.suspend((): Effect.Effect<Acquired> => {
          if (hasAmbientSqlTransactionSync(callerFiber)) {
            return Effect.die(new Error("DrainGuard.runDrain cannot run inside an active SQLite transaction"))
          }
          const inHook = isInRunnerHookSync(callerFiber)
          const waiter = Context.getReferenceUnsafe(callerFiber.context, ActiveDrainOwner)
          if (inHook || wouldCycle(waiter, target)) {
            return Effect.succeed({ cyclic: true })
          }
          if (waiter !== undefined) addEdge(waiter, target)
          return Effect.succeed({ cyclic: false, waiter })
        }),
        (acquired): Effect.Effect<DrainResult<A, B>, E | E2> =>
          acquired.cyclic
            ? restore(Effect.suspend(() => opts.onCycle)).pipe(
                Effect.map((value): DrainResult<A, B> => ({ drained: false, value })),
              )
            : restore(Effect.suspend(() => opts.drain)).pipe(
                Effect.map((value): DrainResult<A, B> => ({ drained: true, value })),
              ),
        (acquired) =>
          Effect.sync(() => {
            if (acquired.cyclic || acquired.waiter === undefined) return
            removeEdge(acquired.waiter, target)
          }),
      ),
    ),
  )
}

function makeChannelImpl<A, E>(
  capacity: number | undefined,
  onOverflow?: (hasWaiter: boolean) => void,
): SyncChannel<A, E> {
  type Waiter = {
    readonly resume: (eff: Effect.Effect<Option.Option<A>, E>) => void
    readonly dispatcher: Scheduler.SchedulerDispatcher
    done: boolean
  }

  const items: Array<A> = []
  const waiters: Array<Waiter> = []
  let head = 0
  let ended = false
  let overflowed = false
  let wakeScheduled = false

  function compact(): void {
    if (head >= items.length) {
      items.length = 0
      head = 0
      return
    }
    if (head >= 1024 && head * 2 >= items.length) {
      const remaining = items.slice(head)
      items.length = 0
      for (const item of remaining) items.push(item)
      head = 0
    }
  }

  function deliverNext(): void {
    wakeScheduled = false
    while (waiters.length > 0) {
      const waiter = waiters[0]!
      if (waiter.done) {
        waiters.shift()
        continue
      }
      if (overflowed) {
        waiters.shift()
        waiter.done = true
        const err = new SyncChannelOverflowError({ capacity: capacity ?? 0 }) as E
        waiter.dispatcher.scheduleTask(() => waiter.resume(Effect.fail(err)), 0)
        continue
      }
      if (head < items.length) {
        waiters.shift()
        waiter.done = true
        const item = items[head++]!
        compact()
        waiter.dispatcher.scheduleTask(() => waiter.resume(Effect.succeed(Option.some(item))), 0)
        continue
      }
      if (ended) {
        waiters.shift()
        waiter.done = true
        waiter.dispatcher.scheduleTask(() => waiter.resume(Effect.succeed(Option.none())), 0)
        continue
      }
      return
    }
  }

  function scheduleWake(): void {
    if (wakeScheduled || waiters.length === 0) return
    wakeScheduled = true
    queueMicrotask(deliverNext)
  }

  function offer(item: A): void {
    if (ended || overflowed) return
    const buffered = items.length - head
    if (capacity !== undefined && buffered >= capacity) {
      overflowed = true
      ended = true
      items.length = 0
      head = 0
      const hasWaiter = waiters.some((w) => !w.done)
      scheduleWake()
      try {
        onOverflow?.(hasWaiter)
      } catch {}
      return
    }
    items.push(item)
    scheduleWake()
  }

  function end(): void {
    if (ended || overflowed) return
    ended = true
    scheduleWake()
  }

  const take: Effect.Effect<Option.Option<A>, E> = Effect.callback<Option.Option<A>, E>(function (resume) {
    if (overflowed) {
      resume(Effect.fail(new SyncChannelOverflowError({ capacity: capacity ?? 0 }) as E))
      return
    }
    if (head < items.length && waiters.length === 0) {
      const item = items[head++]!
      compact()
      resume(Effect.succeed(Option.some(item)))
      return
    }
    if (ended && head >= items.length) {
      resume(Effect.succeed(Option.none()))
      return
    }
    const entry: Waiter = {
      resume: (eff) => resume(eff),
      dispatcher: this.makeDispatcher(),
      done: false,
    }
    waiters.push(entry)
    scheduleWake()
    return Effect.sync(() => {
      entry.done = true
      const idx = waiters.indexOf(entry)
      if (idx >= 0) waiters.splice(idx, 1)
    })
  })

  const toStream = (): Stream.Stream<A, E> =>
    Stream.unfold(undefined, () =>
      take.pipe(Effect.map((opt) => (Option.isSome(opt) ? ([opt.value, undefined] as const) : undefined))),
    )

  return { offer, end, take, toStream }
}

export function makeSyncChannel<A>(): SyncChannel<A, never> {
  return makeChannelImpl<A, never>(undefined)
}

export function makeBoundedSyncChannel<A>(
  capacity: number,
  onOverflow?: (hasWaiter: boolean) => void,
): SyncChannel<A, SyncChannelOverflowError> {
  return makeChannelImpl<A, SyncChannelOverflowError>(capacity, onOverflow)
}

export function forkSupervised<A, E>(
  scope: Scope.Scope,
  owner: DrainOwner | undefined,
  work: Effect.Effect<A, E>,
  opts: {
    readonly startGate?: Deferred.Deferred<void>
    readonly startImmediately?: boolean
    readonly canStart?: () => boolean
    readonly contextServices?: ReadonlyArray<readonly [string, unknown]>
    readonly onForked?: (fiber: Fiber.Fiber<A, E>, revokeWork: (opts?: RevokeOptions) => void) => void
    readonly onSettled: (exit: Exit.Exit<A, E>, externallyInterrupted: boolean) => Effect.Effect<void>
    readonly onRelease: () => void
  },
): Effect.Effect<Fiber.Fiber<A, E>> {
  return Effect.gen(function* () {
    const startGate = opts.startGate
    const startImmediately = opts.startImmediately === true
    const contextServices = opts.contextServices !== undefined ? [...opts.contextServices] : undefined
    const canStart = opts.canStart ?? (() => true)
    let settled = false
    let released = false
    let revoked = false
    let workEntered = false
    let fiberRef: Fiber.Fiber<A, E> | undefined
    let childScope: Scope.Closeable | undefined

    const isRevoked = (): boolean => revoked || isScopeClosed(scope) || owner?.isExplicitlyCancelled?.() === true

    const revokeWork = (revokeOpts?: RevokeOptions): void => {
      if (revokeOpts?.onlyIfNotEntered === true && workEntered) return
      revoked = true
      const f = fiberRef
      if (f !== undefined && f.pollUnsafe() === undefined) {
        interruptSafelyAsync(f, revokeOpts?.fiberId)
      }
    }

    const releaseOnce = (): void => {
      if (released) return
      released = true
      try {
        opts.onRelease()
      } catch {}
      if (childScope !== undefined) {
        const cs = childScope
        childScope = undefined
        Effect.runFork(Scope.close(cs, Exit.void).pipe(Effect.catchCause(() => Effect.void)))
      }
    }

    const settleOnce = (exit: Exit.Exit<A, E>, externallyInterrupted: boolean): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (settled) return
          settled = true
          yield* Effect.suspend(() => opts.onSettled(exit, externallyInterrupted)).pipe(
            Effect.catchCause(() => Effect.void),
          )
        }),
      )

    const body = Effect.withFiber((selfFiber) =>
      Effect.gen(function* () {
        if (startGate !== undefined) {
          const gateExit = yield* Effect.exit(Effect.interruptible(Deferred.await(startGate)))
          if (Exit.isFailure(gateExit)) {
            const extInt = !revoked && hasExternalInterrupt(gateExit.cause, selfFiber.id)
            yield* settleOnce(Exit.failCause(gateExit.cause), extInt)
            return yield* Exit.failCause(gateExit.cause)
          }
        }
        let allowed = true
        let predicateFailed = false
        let predicateError: unknown
        try {
          allowed = !isRevoked() && canStart()
        } catch (err) {
          allowed = false
          predicateFailed = true
          predicateError = err
        }
        if (!allowed) {
          const exit: Exit.Exit<A, E> = predicateFailed ? Exit.die(predicateError) : Exit.interrupt(selfFiber.id)
          const extInt = !predicateFailed && isScopeClosed(scope) && owner?.isExplicitlyCancelled?.() !== true
          yield* settleOnce(exit, extInt)
          return yield* exit
        }
        workEntered = true
        const exit = yield* Effect.exit(
          Effect.interruptible(work.pipe(Effect.provideService(Scheduler.PreventSchedulerYield, false))),
        )
        const extInt =
          owner?.isExplicitlyCancelled?.() !== true &&
          (isScopeClosed(scope) || (Exit.isFailure(exit) && hasExternalInterrupt(exit.cause, selfFiber.id)))
        yield* settleOnce(exit, extInt)
        return yield* exit
      }),
    )

    const detached = Effect.updateContext(body, (ctx: Context.Context<never>) => {
      const map = buildCleanMap(ctx, owner, false, contextServices)
      map.delete(ActiveSqlTxTokens.key)
      return Context.makeUnsafe<never>(map)
    })

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkDetach(detached, { uninterruptible: true, startImmediately })
        fiberRef = fiber
        opts.onForked?.(fiber, revokeWork)
        // Release strictly after fiber termination (which runs after Effect interrupts & awaits all child fibers).
        fiber.addObserver(() => {
          releaseOnce()
        })
        if (released || fiber.pollUnsafe() !== undefined) {
          releaseOnce()
          return fiber
        }
        if (isScopeClosed(scope)) {
          revokeWork()
          interruptSafelyAsync(fiber)
          return fiber
        }
        const callerFiber = yield* Effect.fiber
        const forkedScope = yield* Scope.fork(scope, "parallel")
        childScope = forkedScope
        let registering = true
        yield* Scope.addFinalizer(
          forkedScope,
          Effect.suspend(() => {
            if (released) return Effect.void
            revokeWork()
            if (fiber.pollUnsafe() !== undefined) return Effect.void
            return Effect.gen(function* () {
              const currentFiber = yield* Effect.fiber
              // If scope closed concurrently during Scope.addFinalizer registration, Effect invokes
              // the finalizer inline on callerFiber (which may hold a SynchronizedRef permit needed
              // by fiber's onSettled). Interrupt asynchronously instead of deadlocking inline.
              if (registering && currentFiber === callerFiber) {
                interruptSafelyAsync(fiber)
                return
              }
              if (owner === undefined) {
                yield* interruptSafely(fiber)
                return
              }
              yield* runDrain(owner, {
                drain: interruptSafely(fiber),
                onCycle: Effect.sync(() => interruptSafelyAsync(fiber)),
              })
            })
          }),
        )
        registering = false
        if (released && childScope !== undefined) {
          const cs = childScope
          childScope = undefined
          Effect.runFork(Scope.close(cs, Exit.void).pipe(Effect.catchCause(() => Effect.void)))
        }
        return fiber
      }),
    )
  })
}
