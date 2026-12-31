export * as SessionTreeActivity from "./tree-activity"

import { Cause, Context, Deferred, Effect, Exit, Layer, Scope } from "effect"
import { eq } from "drizzle-orm"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import type { Info } from "@opencode-ai/core/background-job"
import { Database } from "@opencode-ai/core/database/database"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionTreeActivityEvent } from "@opencode-ai/schema/session-tree-activity-event"
import { EventV2Bridge } from "@/event-v2-bridge"
import { MessageID, SessionID } from "./schema"

const ROOT_CACHE_MAX = 4_096
const MAX_PARENT_HOPS = 1_024

export interface LeaseHandle {
  readonly release: () => void
}

export interface ResolvedTree {
  readonly rootID: SessionID
  readonly ancestors: ReadonlyArray<SessionID>
}

export interface AcquireOptions {
  readonly messageID?: MessageID
  readonly ancestors?: ReadonlyArray<SessionID>
}

export interface GenerationHandle {
  readonly scope: Scope.Closeable
  readonly startDrain: (drain: Effect.Effect<void>) => boolean
  readonly registerPostDrain: (fn: () => Effect.Effect<void>) => boolean
  readonly trackPendingDrain: (owner: DrainGuard.DrainOwner, done: Deferred.Deferred<void>) => () => void
}

type ActiveSessionLeaseEntry = {
  refs: number
  readonly rootID: SessionID
  ancestors: ReadonlyArray<SessionID>
}

type SharedActivityDomain = {
  refs: number
  totalActiveLeases: number
  readonly liveEvents: Set<EventV2.Interface>
  readonly rootCache: Map<SessionID, ResolvedTree>
  readonly activeCounts: Map<SessionID, number>
  readonly activeSessionLeases: Map<SessionID, ActiveSessionLeaseEntry>
}

const sharedDomains = new Map<string | symbol, SharedActivityDomain>()

function getOrCreateSharedDomain(token: string | symbol): SharedActivityDomain {
  const existing = sharedDomains.get(token)
  if (existing !== undefined) return existing
  const created: SharedActivityDomain = {
    refs: 0,
    totalActiveLeases: 0,
    liveEvents: new Set(),
    rootCache: new Map(),
    activeCounts: new Map(),
    activeSessionLeases: new Map(),
  }
  sharedDomains.set(token, created)
  return created
}

function retireSharedDomainIfUnused(token: string | symbol, dom: SharedActivityDomain): void {
  if (dom.refs > 0 || dom.totalActiveLeases > 0) return
  if (sharedDomains.get(token) === dom) sharedDomains.delete(token)
}

function touchRootCache(dom: SharedActivityDomain, id: SessionID, entry: ResolvedTree): void {
  if (dom.rootCache.has(id) && dom.rootCache.size < ROOT_CACHE_MAX) {
    dom.rootCache.set(id, entry)
    return
  }
  dom.rootCache.delete(id)
  dom.rootCache.set(id, entry)
  if (dom.rootCache.size <= ROOT_CACHE_MAX) return
  const oldest = dom.rootCache.keys().next().value
  if (oldest !== undefined) dom.rootCache.delete(oldest)
}

export function extractJobSessionID(info: Info): SessionID | undefined {
  const metaSession = info.metadata?.sessionId
  if (typeof metaSession === "string" && metaSession.startsWith("ses")) return SessionID.make(metaSession)
  if (info.type === "agent" && info.id.startsWith("ses")) return SessionID.make(info.id)
  return undefined
}

export interface Interface {
  readonly resolveTree: (sessionID: SessionID) => Effect.Effect<ResolvedTree>
  readonly resolveRoot: (sessionID: SessionID) => Effect.Effect<SessionID>
  readonly resolveJobRoot: (info: Info) => Effect.Effect<
    | {
        readonly rootID: SessionID
        readonly sessionID: SessionID
        readonly ancestors: ReadonlyArray<SessionID>
      }
    | undefined
  >
  readonly tryAcquireSync: (
    rootID: SessionID,
    sessionID: SessionID,
    opts?: AcquireOptions,
  ) => LeaseHandle | undefined
  readonly acquireSync: (rootID: SessionID, sessionID: SessionID, opts?: AcquireOptions) => LeaseHandle
  readonly activeCount: (rootID: SessionID) => Effect.Effect<number>
  readonly activeDescendantsOf: (sessionID: SessionID) => ReadonlyArray<SessionID>
  readonly isActiveDescendantOf: (candidateID: SessionID, ancestorID: SessionID) => boolean
  readonly isShuttingDown: () => boolean
  readonly beginGeneration: (name: string) => Effect.Effect<GenerationHandle, never, Scope.Scope>
  readonly awaitAllDrains: () => Effect.Effect<void>
  readonly diagnostics: () => {
    readonly activeRootCount: number
    readonly rootCacheSize: number
    readonly sharedDomainCount: number
    readonly pendingExternalDrainCount: number
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionTreeActivity") {}

export class DrainBarrierService extends Context.Service<DrainBarrierService, { readonly ready: true }>()(
  "@opencode/SessionTreeActivityDrainBarrier",
) {}

export function diagnostics(): {
  readonly activeRootCount: number
  readonly rootCacheSize: number
  readonly sharedDomainCount: number
} {
  let activeRootCount = 0
  let rootCacheSize = 0
  for (const dom of sharedDomains.values()) {
    activeRootCount += dom.activeCounts.size
    rootCacheSize += dom.rootCache.size
  }
  return { activeRootCount, rootCacheSize, sharedDomainCount: sharedDomains.size }
}

function makeInvalidateHandler(dom: SharedActivityDomain): (event: EventV2.Payload) => void {
  return (event) => {
    if (event.type === SessionV1.Event.Deleted.type) {
      const data = event.data as { readonly sessionID?: SessionID; readonly info?: { readonly id?: SessionID } }
      const deletedID = data?.info?.id ?? data?.sessionID
      if (deletedID !== undefined) {
        dom.rootCache.delete(deletedID)
        for (const [cachedID, entry] of dom.rootCache) {
          if (entry.ancestors.includes(deletedID)) dom.rootCache.delete(cachedID)
        }
      }
    }
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2Bridge.Service
    const db = database.db
    const domainToken = EventV2.domainTokenOf(events)
    const layerScope = yield* Scope.Scope

    type GenerationRecord = {
      readonly name: string
      readonly scope: Scope.Closeable
      readonly postDrains: Array<() => Effect.Effect<void>>
      readonly done: Deferred.Deferred<void, unknown>
      readonly drainOwner: DrainGuard.DrainOwner
      closed: boolean
      postDrainsRan: boolean
      failureCause?: Cause.Cause<unknown>
    }

    type PendingExternalDrain = {
      readonly owner: DrainGuard.DrainOwner
      readonly done: Deferred.Deferred<void>
    }

    let shuttingDown = false
    let drainsClosed = false
    let lateClosingFailure: Cause.Cause<unknown> | undefined
    const activeDrains = new Set<Effect.Effect<void>>()
    const generations = new Set<GenerationRecord>()
    const closingGenerations = new Set<GenerationRecord>()
    const pendingExternalDrains = new Map<Deferred.Deferred<void>, PendingExternalDrain>()
    const shutdownDrainOwner: DrainGuard.DrainOwner = { kind: "delivery" }
    let drainAllPromise: Deferred.Deferred<void, unknown> | undefined

    const dom = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const domain = getOrCreateSharedDomain(domainToken)
        domain.refs += 1
        domain.liveEvents.add(events)
        const offDelete = events.listenSync(makeInvalidateHandler(domain))
        return { domain, offDelete }
      }),
      (acquired) =>
        awaitAllDrains().pipe(
          Effect.ensuring(
            Effect.sync(() => {
              acquired.offDelete()
              acquired.domain.liveEvents.delete(events)
              acquired.domain.refs -= 1
              retireSharedDomainIfUnused(domainToken, acquired.domain)
            }),
          ),
        ),
    )

    const domain = dom.domain

    const closeGenerationScope = (gen: GenerationRecord): Effect.Effect<void> =>
      Scope.close(gen.scope, Exit.void).pipe(Effect.catchCause(() => Effect.void))

    const runPostDrains = (gen: GenerationRecord): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (gen.postDrainsRan) return
          gen.postDrainsRan = true
          const fns = gen.postDrains.splice(0, gen.postDrains.length)
          yield* Effect.forEach(fns, (fn) => Effect.suspend(fn).pipe(Effect.catchCause(() => Effect.void)), {
            concurrency: "unbounded",
            discard: true,
          })
          yield* closeGenerationScope(gen)
          Deferred.doneUnsafe(gen.done, gen.failureCause !== undefined ? Exit.failCause(gen.failureCause) : Exit.void)
        }),
      )

    const nextPendingExternal = (cyclic: Set<PendingExternalDrain>): Array<PendingExternalDrain> => {
      const pending: Array<PendingExternalDrain> = []
      for (const [done, item] of pendingExternalDrains) {
        if (Deferred.isDoneUnsafe(done)) {
          pendingExternalDrains.delete(done)
          continue
        }
        if (!cyclic.has(item)) pending.push(item)
      }
      return pending
    }

    const awaitOutstandingDrains = (): Effect.Effect<Cause.Cause<unknown> | undefined> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const seenClosing = new Set<GenerationRecord>()
          const collectedClosing = new Set<GenerationRecord>()
          const cyclicClosing = new Set<GenerationRecord>()
          const cyclicExternal = new Set<PendingExternalDrain>()
          let firstOutstandingFailure: Cause.Cause<unknown> | undefined
          while (true) {
            for (const g of closingGenerations) seenClosing.add(g)
            const pendingGen = [...seenClosing].filter(
              (g) => !cyclicClosing.has(g) && !collectedClosing.has(g),
            )
            const pendingExt = nextPendingExternal(cyclicExternal)
            if (pendingGen.length === 0 && pendingExt.length === 0) {
              return firstOutstandingFailure ?? lateClosingFailure
            }
            if (pendingGen.length > 0) {
              const closingExits = yield* Effect.forEach(
                pendingGen,
                (closing) => {
                  if (Deferred.isDoneUnsafe(closing.done)) {
                    collectedClosing.add(closing)
                    return Effect.exit(Deferred.await(closing.done))
                  }
                  let hitCycle = false
                  return Effect.exit(
                    DrainGuard.runDrain(closing.drainOwner, {
                      drain: Deferred.await(closing.done),
                      onCycle: Effect.sync(() => {
                        hitCycle = true
                        cyclicClosing.add(closing)
                        if (closing.failureCause !== undefined && firstOutstandingFailure === undefined) {
                          firstOutstandingFailure = closing.failureCause
                        }
                      }),
                    }).pipe(Effect.asVoid),
                  ).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (!hitCycle) collectedClosing.add(closing)
                      }),
                    ),
                  )
                },
                { concurrency: "unbounded" },
              )
              for (const ex of closingExits) {
                if (firstOutstandingFailure === undefined && Exit.isFailure(ex)) firstOutstandingFailure = ex.cause
              }
            }
            if (pendingExt.length > 0) {
              yield* Effect.forEach(
                pendingExt,
                (item) =>
                  DrainGuard.runDrain(item.owner, {
                    drain: Deferred.await(item.done),
                    onCycle: Effect.sync(() => {
                      cyclicExternal.add(item)
                    }),
                  }).pipe(Effect.asVoid),
                { concurrency: "unbounded", discard: true },
              )
            }
          }
        }),
      )

    const awaitAllDrains: Interface["awaitAllDrains"] = () =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* DrainGuard.assertNotInSqlTransaction("SessionTreeActivity.awaitAllDrains")
          // Resolve callerOwner BEFORE checking/installing drainAllPromise so no cooperative
          // yield can interleave between gate observation and gate installation.
          const callerOwner = yield* DrainGuard.ActiveDrainOwner
          shuttingDown = true
          if (drainAllPromise !== undefined) {
            const gateToAwait = drainAllPromise
            const gateExit = yield* Effect.exit(
              Deferred.isDoneUnsafe(gateToAwait)
                ? Deferred.await(gateToAwait)
                : DrainGuard.runDrain(shutdownDrainOwner, {
                    drain: Deferred.await(gateToAwait),
                    onCycle: Effect.void,
                  }),
            )
            // Cycle exemptions are caller-local: if the primary shutdown caller skipped an
            // in-flight closing generation or directory-disposal entry due to a cycle, non-cyclic
            // subsequent callers must still await those unfinished drains before returning.
            const outstandingFailure = yield* awaitOutstandingDrains()
            if (Exit.isFailure(gateExit)) return yield* Exit.failCause(gateExit.cause as Cause.Cause<never>)
            if (outstandingFailure !== undefined) {
              return yield* Exit.failCause(outstandingFailure as Cause.Cause<never>)
            }
            return
          }
          const gate = Deferred.makeUnsafe<void, unknown>()
          drainAllPromise = gate
          if (callerOwner !== undefined && callerOwner !== shutdownDrainOwner) {
            DrainGuard.addEdge(callerOwner, shutdownDrainOwner)
          }
          let firstFailure: Cause.Cause<unknown> | undefined
          try {
            const drainedGens = new Set<GenerationRecord>()
            // Snapshot concurrently closing generations synchronously upon installing the shutdown gate
            // so a closing generation that fails and removes itself while sibling generations close
            // never escapes failure propagation.
            const seenClosing = new Set<GenerationRecord>(closingGenerations)
            const collectedClosing = new Set<GenerationRecord>()
            const cyclicClosing = new Set<GenerationRecord>()
            const cyclicExternal = new Set<PendingExternalDrain>()
            const nextPendingClosing = (): Array<GenerationRecord> => {
              for (const g of closingGenerations) seenClosing.add(g)
              return [...seenClosing].filter((g) => !cyclicClosing.has(g) && !collectedClosing.has(g))
            }
            yield* Effect.gen(function* () {
              // Close generation scopes first so producers register/run drains while postDrain services stay alive
              while (
                generations.size > 0 ||
                activeDrains.size > 0 ||
                nextPendingClosing().length > 0 ||
                nextPendingExternal(cyclicExternal).length > 0
              ) {
                for (const g of closingGenerations) seenClosing.add(g)
                const gens = [...generations]
                generations.clear()
                for (const gen of gens) drainedGens.add(gen)
                if (gens.length > 0) {
                  const exits = yield* Effect.forEach(gens, (gen) => Effect.exit(Scope.close(gen.scope, Exit.void)), {
                    concurrency: "unbounded",
                  })
                  for (let i = 0; i < exits.length; i += 1) {
                    const ex = exits[i]!
                    if (Exit.isFailure(ex)) {
                      gens[i]!.failureCause = ex.cause
                      if (firstFailure === undefined) firstFailure = ex.cause
                    }
                  }
                }
                while (activeDrains.size > 0) {
                  const drains = [...activeDrains]
                  activeDrains.clear()
                  yield* Effect.forEach(drains, (d) => d.pipe(Effect.catchCause(() => Effect.void)), {
                    concurrency: "unbounded",
                    discard: true,
                  })
                }
                const pendingClosing = nextPendingClosing()
                if (pendingClosing.length > 0) {
                  const closingExits = yield* Effect.forEach(
                    pendingClosing,
                    (closing) => {
                      if (Deferred.isDoneUnsafe(closing.done)) {
                        collectedClosing.add(closing)
                        return Effect.exit(Deferred.await(closing.done))
                      }
                      let hitCycle = false
                      return Effect.exit(
                        DrainGuard.runDrain(closing.drainOwner, {
                          drain: Deferred.await(closing.done),
                          onCycle: Effect.sync(() => {
                            hitCycle = true
                            cyclicClosing.add(closing)
                            if (closing.failureCause !== undefined) {
                              if (firstFailure === undefined) firstFailure = closing.failureCause
                              if (lateClosingFailure === undefined) lateClosingFailure = closing.failureCause
                            }
                          }),
                        }).pipe(Effect.asVoid),
                      ).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            if (!hitCycle) collectedClosing.add(closing)
                          }),
                        ),
                      )
                    },
                    { concurrency: "unbounded" },
                  )
                  for (const ex of closingExits) {
                    if (firstFailure === undefined && Exit.isFailure(ex)) firstFailure = ex.cause
                  }
                }
                const pendingExt = nextPendingExternal(cyclicExternal)
                if (pendingExt.length > 0) {
                  yield* Effect.forEach(
                    pendingExt,
                    (item) =>
                      DrainGuard.runDrain(item.owner, {
                        drain: Deferred.await(item.done),
                        onCycle: Effect.sync(() => {
                          cyclicExternal.add(item)
                        }),
                      }).pipe(Effect.asVoid),
                    { concurrency: "unbounded", discard: true },
                  )
                }
              }
              drainsClosed = true
              yield* Effect.forEach([...drainedGens], runPostDrains, { concurrency: "unbounded", discard: true })
            }).pipe(Effect.provideService(DrainGuard.ActiveDrainOwner, shutdownDrainOwner))
          } finally {
            drainsClosed = true
            if (callerOwner !== undefined && callerOwner !== shutdownDrainOwner) {
              DrainGuard.removeEdge(callerOwner, shutdownDrainOwner)
            }
            const resolvedFailure = firstFailure ?? lateClosingFailure
            Deferred.doneUnsafe(gate, resolvedFailure !== undefined ? Exit.failCause(resolvedFailure) : Exit.void)
          }
          const finalFailure = firstFailure ?? lateClosingFailure
          if (finalFailure !== undefined) return yield* Exit.failCause(finalFailure as Cause.Cause<never>)
        }),
      )

    const beginGeneration: Interface["beginGeneration"] = (name) =>
      Effect.gen(function* () {
        yield* DrainGuard.assertNotInSqlTransaction(`SessionTreeActivity.beginGeneration(${name})`)
        if (shuttingDown || drainsClosed || DrainGuard.isScopeClosed(layerScope)) {
          return yield* Effect.die(new Error(`Cannot begin generation ${name}: tree activity is shutting down`))
        }
        const callerScope = yield* Scope.Scope
        const genScope = yield* Scope.make("parallel")
        // Re-verify synchronously after cooperative yields before registering in `generations`
        // so a concurrent `awaitAllDrains()` cannot finish without seeing this generation.
        if (shuttingDown || drainsClosed || DrainGuard.isScopeClosed(layerScope)) {
          yield* Scope.close(genScope, Exit.void).pipe(Effect.catchCause(() => Effect.void))
          return yield* Effect.die(new Error(`Cannot begin generation ${name}: tree activity is shutting down`))
        }
        const rec: GenerationRecord = {
          name,
          scope: genScope,
          postDrains: [],
          done: Deferred.makeUnsafe<void, unknown>(),
          drainOwner: {},
          closed: false,
          postDrainsRan: false,
        }
        generations.add(rec)
        yield* Scope.addFinalizer(
          callerScope,
          Effect.uninterruptible(
            Effect.gen(function* () {
              // Assert outside active SQL transactions BEFORE mutating generation membership so a
              // rejected close leaves `rec` registered with its producer scope intact for later shutdown.
              yield* DrainGuard.assertNotInSqlTransaction(`SessionTreeActivity.closeGeneration(${name})`)
              // Once shutdown begins, awaitAllDrains() owns all registered generations through both
              // Scope.close(gen.scope) and runPostDrains(gen); concurrent callerScope closes must not
              // steal runPostDrains after drainsClosed flips true and let shutdown settle early.
              if (shuttingDown) {
                rec.closed = true
                return
              }
              rec.closed = true
              generations.delete(rec)
              closingGenerations.add(rec)
              const outerOwner = yield* DrainGuard.ActiveDrainOwner
              if (outerOwner !== undefined && outerOwner !== rec.drainOwner) {
                DrainGuard.addEdge(outerOwner, rec.drainOwner)
              }
              const scopeExit = yield* Effect.gen(function* () {
                const exit = yield* Effect.exit(Scope.close(rec.scope, Exit.void))
                if (Exit.isFailure(exit)) {
                  rec.failureCause = exit.cause
                  if (shuttingDown && lateClosingFailure === undefined) lateClosingFailure = exit.cause
                }
                yield* runPostDrains(rec)
                return exit
              }).pipe(
                Effect.provideService(DrainGuard.ActiveDrainOwner, rec.drainOwner),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (outerOwner !== undefined && outerOwner !== rec.drainOwner) {
                      DrainGuard.removeEdge(outerOwner, rec.drainOwner)
                    }
                    if (shuttingDown && rec.failureCause !== undefined && lateClosingFailure === undefined) {
                      lateClosingFailure = rec.failureCause
                    }
                    closingGenerations.delete(rec)
                    Deferred.doneUnsafe(
                      rec.done,
                      rec.failureCause !== undefined ? Exit.failCause(rec.failureCause) : Exit.void,
                    )
                  }),
                ),
              )
              if (Exit.isFailure(scopeExit)) return yield* Exit.failCause(scopeExit.cause)
            }),
          ),
        )
        const startDrain = (drain: Effect.Effect<void>): boolean => {
          if (drainsClosed || (!shuttingDown && !DrainGuard.isScopeClosed(layerScope))) return false
          activeDrains.add(drain)
          return true
        }
        const registerPostDrain = (fn: () => Effect.Effect<void>): boolean => {
          if (rec.postDrainsRan || drainsClosed) return false
          rec.postDrains.push(fn)
          return true
        }
        const trackPendingDrain = (owner: DrainGuard.DrainOwner, done: Deferred.Deferred<void>): (() => void) => {
          if (Deferred.isDoneUnsafe(done)) return () => {}
          let item = pendingExternalDrains.get(done)
          if (item === undefined) {
            item = { owner, done }
            pendingExternalDrains.set(done, item)
          }
          const tracked = item
          return () => {
            if (pendingExternalDrains.get(done) === tracked) pendingExternalDrains.delete(done)
          }
        }
        return { scope: genScope, startDrain, registerPostDrain, trackPendingDrain }
      })

    const resolveTree: Interface["resolveTree"] = Effect.fn("SessionTreeActivity.resolveTree")(function* (
      sessionID: SessionID,
    ) {
      const live = domain.activeSessionLeases.get(sessionID)
      if (live !== undefined) {
        return { rootID: live.rootID, ancestors: live.ancestors }
      }
      const cached = domain.rootCache.get(sessionID)
      if (cached !== undefined) {
        touchRootCache(domain, sessionID, cached)
        return cached
      }

      const inOuterTx = yield* DrainGuard.hasAmbientSqlTransaction
      const visited: Array<SessionID> = []
      const seen = new Set<SessionID>()
      let current: SessionID = sessionID
      let resolvedRoot: SessionID | undefined
      let tailAncestors: ReadonlyArray<SessionID> | undefined
      let cacheable = !inOuterTx

      for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
        if (seen.has(current)) {
          cacheable = false
          resolvedRoot = current
          break
        }
        const liveCur = domain.activeSessionLeases.get(current)
        if (liveCur !== undefined) {
          cacheable = false
          resolvedRoot = liveCur.rootID
          tailAncestors = liveCur.ancestors
          break
        }
        const cachedCur = domain.rootCache.get(current)
        if (cachedCur !== undefined) {
          touchRootCache(domain, current, cachedCur)
          resolvedRoot = cachedCur.rootID
          tailAncestors = cachedCur.ancestors
          break
        }
        const row = yield* db
          .select({ parentID: SessionTable.parent_id })
          .from(SessionTable)
          .where(eq(SessionTable.id, current))
          .get()
          .pipe(Effect.orDie)
        if (row === undefined) {
          if (visited.length > 0) {
            return yield* Effect.die(
              new Error(`SessionTreeActivity: session ${sessionID} references missing ancestor ${current}`),
            )
          }
          cacheable = false
          resolvedRoot = current
          visited.push(current)
          break
        }
        seen.add(current)
        visited.push(current)
        if (!row.parentID) {
          resolvedRoot = current
          break
        }
        current = SessionID.make(row.parentID)
      }

      if (resolvedRoot === undefined) {
        return yield* Effect.die(
          new Error(`SessionTreeActivity: session ${sessionID} exceeded maximum ancestry depth (${MAX_PARENT_HOPS})`),
        )
      }

      const fullAncestors: ReadonlyArray<SessionID> =
        tailAncestors !== undefined ? [...visited, ...tailAncestors] : visited

      if (fullAncestors.length > MAX_PARENT_HOPS) {
        return yield* Effect.die(
          new Error(`SessionTreeActivity: session ${sessionID} exceeded maximum ancestry depth (${MAX_PARENT_HOPS})`),
        )
      }

      if (cacheable && fullAncestors.length > 0) {
        for (let i = visited.length - 1; i >= 0; i--) {
          const id = visited[i]!
          const suffix = fullAncestors.slice(i)
          touchRootCache(domain, id, { rootID: resolvedRoot, ancestors: suffix })
        }
      }

      return { rootID: resolvedRoot, ancestors: fullAncestors }
    })

    const resolveRoot: Interface["resolveRoot"] = (sessionID) => {
      const live = domain.activeSessionLeases.get(sessionID)
      if (live !== undefined) return Effect.succeed(live.rootID)
      const cached = domain.rootCache.get(sessionID)
      if (cached !== undefined) {
        touchRootCache(domain, sessionID, cached)
        return Effect.succeed(cached.rootID)
      }
      return resolveTree(sessionID).pipe(Effect.map((tree) => tree.rootID))
    }

    const resolveJobRoot: Interface["resolveJobRoot"] = Effect.fn("SessionTreeActivity.resolveJobRoot")(function* (
      info: Info,
    ) {
      const sessionID = extractJobSessionID(info)
      if (sessionID === undefined) return undefined
      const tree = yield* resolveTree(sessionID)
      return { rootID: tree.rootID, sessionID, ancestors: tree.ancestors }
    })

    const tryAcquireSync: Interface["tryAcquireSync"] = (rootID, sessionID, opts) => {
      if (shuttingDown || DrainGuard.isScopeClosed(layerScope)) return undefined
      const ancestors: ReadonlyArray<SessionID> =
        opts?.ancestors !== undefined && opts.ancestors.length > 0
          ? opts.ancestors
          : rootID === sessionID
            ? [sessionID]
            : [sessionID, rootID]

      const prevCount = domain.activeCounts.get(rootID) ?? 0
      const nextActive = prevCount + 1
      domain.activeCounts.set(rootID, nextActive)
      domain.totalActiveLeases += 1

      const existingLease = domain.activeSessionLeases.get(sessionID)
      const prevAncestors = existingLease?.ancestors
      if (existingLease !== undefined) {
        existingLease.refs += 1
        if (ancestors.length > existingLease.ancestors.length) existingLease.ancestors = ancestors
      }
      if (existingLease === undefined) {
        domain.activeSessionLeases.set(sessionID, { refs: 1, rootID, ancestors })
      }

      const payload: {
        readonly rootID: SessionID
        readonly sessionID: SessionID
        readonly active: number
        readonly messageID?: MessageID
      } =
        opts?.messageID !== undefined
          ? { rootID, sessionID, active: nextActive, messageID: opts.messageID }
          : { rootID, sessionID, active: nextActive }
      try {
        events.publishSync(SessionTreeActivityEvent.Activity, payload)
      } catch (err) {
        if (prevCount === 0) domain.activeCounts.delete(rootID)
        if (prevCount > 0) domain.activeCounts.set(rootID, prevCount)
        domain.totalActiveLeases = Math.max(0, domain.totalActiveLeases - 1)
        if (existingLease !== undefined) {
          existingLease.refs -= 1
          if (prevAncestors !== undefined) existingLease.ancestors = prevAncestors
        }
        if (existingLease === undefined) {
          domain.activeSessionLeases.delete(sessionID)
        }
        retireSharedDomainIfUnused(domainToken, domain)
        throw err
      }

      let released = false
      const release = (): void => {
        if (released) return
        released = true
        const current = domain.activeCounts.get(rootID)
        if (current === undefined || current <= 0) {
          Effect.runFork(
            Effect.logError("SessionTreeActivity release underflow: missing or zero active count", {
              rootID,
              sessionID,
            }),
          )
          return
        }
        const next = current - 1
        if (next === 0) domain.activeCounts.delete(rootID)
        if (next > 0) domain.activeCounts.set(rootID, next)

        const leaseEntry = domain.activeSessionLeases.get(sessionID)
        if (leaseEntry !== undefined) {
          leaseEntry.refs -= 1
          if (leaseEntry.refs <= 0) domain.activeSessionLeases.delete(sessionID)
        }

        domain.totalActiveLeases = Math.max(0, domain.totalActiveLeases - 1)

        const publisher = domain.liveEvents.has(events) ? events : (domain.liveEvents.values().next().value ?? events)
        publisher.publishSync(SessionTreeActivityEvent.Activity, { rootID, sessionID, active: next })
        retireSharedDomainIfUnused(domainToken, domain)
      }

      return { release }
    }

    const acquireSync: Interface["acquireSync"] = (rootID, sessionID, opts) => {
      const handle = tryAcquireSync(rootID, sessionID, opts)
      if (handle === undefined) {
        throw new Error(`SessionTreeActivity is shutting down; cannot acquire lease for ${sessionID}`)
      }
      return handle
    }

    const activeCount: Interface["activeCount"] = (rootID) =>
      Effect.sync(() => domain.activeCounts.get(rootID) ?? 0)

    const activeDescendantsOf: Interface["activeDescendantsOf"] = (sessionID) => {
      const out: SessionID[] = []
      for (const [candidateID, entry] of domain.activeSessionLeases) {
        if (candidateID === sessionID) continue
        if (entry.ancestors.includes(sessionID)) out.push(candidateID)
      }
      return out
    }

    const isActiveDescendantOf: Interface["isActiveDescendantOf"] = (candidateID, ancestorID) => {
      if (candidateID === ancestorID) return false
      const entry = domain.activeSessionLeases.get(candidateID)
      if (entry === undefined) return false
      return entry.ancestors.includes(ancestorID)
    }

    return Service.of({
      resolveTree,
      resolveRoot,
      resolveJobRoot,
      tryAcquireSync,
      acquireSync,
      activeCount,
      activeDescendantsOf,
      isActiveDescendantOf,
      isShuttingDown: () => shuttingDown || DrainGuard.isScopeClosed(layerScope),
      beginGeneration,
      awaitAllDrains,
      diagnostics: () => ({
        ...diagnostics(),
        pendingExternalDrainCount: pendingExternalDrains.size,
      }),
    })
  }),
)

const drainBarrierLayer = Layer.effect(
  DrainBarrierService,
  Effect.gen(function* () {
    const activity = yield* Service
    yield* Scope.addFinalizer(yield* Scope.Scope, activity.awaitAllDrains())
    return DrainBarrierService.of({ ready: true })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [Database.node, EventV2Bridge.node],
})

export const drainBarrierNode = LayerNode.make({
  service: DrainBarrierService,
  layer: drainBarrierLayer,
  deps: [node],
})
