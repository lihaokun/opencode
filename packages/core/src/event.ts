// domain-shared EventV2 total order, commit lock, sync channels, and deferred post-commit listeners
export * as EventV2 from "./event"

import fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Cause, Context, Effect, Fiber, Layer, Option, PubSub, Queue, Scheduler, Schema, Stream } from "effect"
import { Event } from "@opencode-ai/schema/event"
import type { Data, Definition, Payload } from "@opencode-ai/schema/event"
import { Durable } from "@opencode-ai/schema/durable-event-manifest"
import { and, asc, eq, gt, inArray } from "drizzle-orm"
import { Database } from "./database/database"
import { DrainGuard } from "./drain-guard"
import { EventSequenceTable, EventTable } from "./event/sql"
import { Location } from "./location"
import { makeGlobalNode } from "./effect/app-node"

export const ID = Event.ID
export type ID = import("@opencode-ai/schema/event").ID
export type { Data, Definition, Payload } from "@opencode-ai/schema/event"

export type Subscriber<D extends Definition = Definition> = (event: Payload<D>) => Effect.Effect<void>
export type Unsubscribe = Effect.Effect<void>

export type DeferredListenerNotification = {
  readonly event: Payload
  readonly isolateListeners: boolean
  readonly flush: () => Effect.Effect<void>
}

export interface DeferredListenerBatch {
  closed: boolean
  writerFiber?: Fiber.Fiber<unknown, unknown>
  readonly items: Array<DeferredListenerNotification>
}

export const DeferredPostCommitListeners = Context.Reference<DeferredListenerBatch | undefined>(
  "@opencode/EventV2DeferredPostCommitListeners",
  {
    defaultValue: () => undefined,
  },
)

export const PublishAmbient = Context.Reference<unknown>("@opencode/EventPublishAmbient", {
  defaultValue: () => undefined,
})

const payloadAmbient = new WeakMap<Payload, unknown>()

export function publishAmbientOf(event: Payload): unknown {
  return payloadAmbient.get(event)
}

type LocalAllSink = {
  readonly offer: (event: Payload) => void
  readonly end: () => void
}

type LocalEventSubs = {
  readonly allSubscribers: Set<LocalAllSink>
  readonly typedSubscribers: Map<string, Set<DrainGuard.SyncChannel<Payload>>>
}

type SyncWorkItem =
  | { readonly _tag: "event"; readonly event: Payload; readonly publishToBus: boolean; readonly owner: LocalEventSubs }
  | { readonly _tag: "task"; readonly run: () => void }
  | { readonly _tag: "reserved"; ready: boolean; run?: () => void }

type CommitWaiter = {
  readonly grant: () => void
  readonly dispatcher: Scheduler.SchedulerDispatcher
  readonly fiber: Fiber.Fiber<unknown, unknown>
  cancelled: boolean
}

type EventDomain = {
  readonly token: string | symbol
  refs: number
  commitLocked: boolean
  readonly commitWaiters: Array<CommitWaiter>
  flushingSync: boolean
  pendingSyncHead: number
  readonly pendingSyncWork: Array<SyncWorkItem>
  readonly syncListeners: Set<{ readonly fn: (event: Payload) => void }>
  readonly bridgeAdmittedCallbacks: Set<{ readonly fn: (event: Payload) => void }>
  readonly admittedSyncCallbacks: Set<{ readonly fn: (event: Payload) => void; readonly priority: boolean }>
  readonly publishedSyncCallbacks: Set<{ readonly fn: (event: Payload) => void }>
  readonly sequenceListeners: Set<{ readonly fn: (aggregateID: string, nextSeq: number, prevSeq: number) => void }>
  readonly durableWakeups: Map<string, Set<PubSub.PubSub<void>>>
}

const sharedEventDomains = new Map<string | symbol, EventDomain>()
const clientTokens = new WeakMap<object | Function, symbol>()
const eventDomainTokens = new WeakMap<Interface, string | symbol>()
const eventDomainKeys = new WeakMap<Interface, string | undefined>()
const dispatchIdleCallbacks = new Set<{ readonly fn: () => void }>()

let activeSyncDrainDepth = 0
let activeSyncReservationCount = 0
let activeCommitTxDepth = 0

function runSyncObservers(domain: EventDomain, event: Payload): void {
  if (domain.syncListeners.size === 0) return
  const list = [...domain.syncListeners]
  for (const entry of list) {
    try {
      entry.fn(event)
    } catch (err) {
      Effect.runFork(Effect.logError("Event sync listener failed", { eventID: event.id, eventType: event.type, err }))
    }
  }
}

function drainSyncWork(domain: EventDomain): void {
  if (domain.flushingSync) return
  if (domain.pendingSyncHead >= domain.pendingSyncWork.length) return
  const headItem = domain.pendingSyncWork[domain.pendingSyncHead]!
  if (headItem._tag === "reserved" && !headItem.ready) return
  domain.flushingSync = true
  activeSyncDrainDepth += 1
  try {
    while (domain.pendingSyncHead < domain.pendingSyncWork.length) {
      const item = domain.pendingSyncWork[domain.pendingSyncHead]!
      if (item._tag === "reserved" && !item.ready) break
      domain.pendingSyncHead += 1
      if (item._tag === "reserved") {
        if (item.run !== undefined) {
          try {
            item.run()
          } catch (err) {
            Effect.runFork(Effect.logError("Event ordered sync task failed", { err }))
          }
        }
        continue
      }
      if (item._tag === "task") {
        try {
          item.run()
        } catch (err) {
          Effect.runFork(Effect.logError("Event ordered sync task failed", { err }))
        }
        continue
      }
      runSyncObservers(domain, item.event)
      if (!item.publishToBus) continue
      if (domain.publishedSyncCallbacks.size > 0) {
        for (const entry of [...domain.publishedSyncCallbacks]) {
          try {
            entry.fn(item.event)
          } catch (err) {
            Effect.runFork(
              Effect.logError("Event published sync callback failed", {
                eventID: item.event.id,
                eventType: item.event.type,
                err,
              }),
            )
          }
        }
      }
      const typed = item.owner.typedSubscribers.get(item.event.type)
      if (typed !== undefined && typed.size > 0) {
        for (const ch of [...typed]) {
          try {
            ch.offer(item.event)
          } catch (err) {
            Effect.runFork(
              Effect.logError("Event local subscriber failed", {
                eventID: item.event.id,
                eventType: item.event.type,
                err,
              }),
            )
          }
        }
      }
      if (item.owner.allSubscribers.size > 0) {
        for (const ch of [...item.owner.allSubscribers]) {
          try {
            ch.offer(item.event)
          } catch (err) {
            Effect.runFork(
              Effect.logError("Event local subscriber failed", {
                eventID: item.event.id,
                eventType: item.event.type,
                err,
              }),
            )
          }
        }
      }
    }
  } finally {
    if (domain.pendingSyncHead >= domain.pendingSyncWork.length) {
      domain.pendingSyncWork.length = 0
      domain.pendingSyncHead = 0
    }
    domain.flushingSync = false
    activeSyncDrainDepth -= 1
    notifyDispatchIdle()
  }
}

function reserveOrderedSyncOn(domain: EventDomain): { readonly resolve: (run?: () => void) => void } {
  const item: Extract<SyncWorkItem, { readonly _tag: "reserved" }> = { _tag: "reserved", ready: false }
  domain.pendingSyncWork.push(item)
  activeSyncReservationCount += 1
  let settled = false
  return {
    resolve: (run?: () => void) => {
      if (settled) return
      settled = true
      item.run = run
      item.ready = true
      activeSyncReservationCount -= 1
      drainSyncWork(domain)
      notifyDispatchIdle()
    },
  }
}

export function databaseDomainKey(client: unknown): string | undefined {
  try {
    if ((typeof client !== "object" && typeof client !== "function") || client === null || !("config" in client)) {
      return undefined
    }
    const cfg = (client as { readonly config?: unknown }).config
    if (typeof cfg !== "object" || cfg === null || !("filename" in cfg)) return undefined
    const filename = (cfg as { readonly filename?: unknown }).filename
    if (typeof filename !== "string" || filename.length === 0 || filename === ":memory:") return undefined
    const resolved = path.resolve(filename)
    try {
      return fs.realpathSync.native(resolved)
    } catch {
      return resolved
    }
  } catch {
    return undefined
  }
}

export function resolveClientToken(client: unknown): string | symbol {
  const key = databaseDomainKey(client)
  if (key !== undefined) return key
  if ((typeof client === "object" || typeof client === "function") && client !== null) {
    const existing = clientTokens.get(client)
    if (existing !== undefined) return existing
    const sym = Symbol("EventDomain:client")
    clientTokens.set(client, sym)
    return sym
  }
  return Symbol("EventDomain:anonymous")
}

export function domainKeyOf(events: Interface): string | undefined {
  return eventDomainKeys.get(events)
}

export function domainTokenOf(events: Interface): string | symbol {
  const existing = eventDomainTokens.get(events)
  if (existing !== undefined) return existing
  const sym = Symbol("EventDomain:mock")
  eventDomainTokens.set(events, sym)
  return sym
}

export function bindDomainAlias(wrapper: Interface, target: Interface): void {
  const token = domainTokenOf(target)
  const key = domainKeyOf(target)
  eventDomainTokens.set(wrapper, token)
  eventDomainKeys.set(wrapper, key)
}

export function isSyncDrainActive(): boolean {
  return activeSyncDrainDepth > 0 || activeSyncReservationCount > 0
}

export function isCommitTxActive(): boolean {
  return activeCommitTxDepth > 0
}

export function onDispatchIdle(fn: () => void): () => void {
  const entry: { readonly fn: () => void } = { fn }
  dispatchIdleCallbacks.add(entry)
  return () => {
    dispatchIdleCallbacks.delete(entry)
  }
}

function notifyDispatchIdle(): void {
  if (activeSyncDrainDepth !== 0 || activeSyncReservationCount !== 0 || activeCommitTxDepth !== 0) return
  for (const entry of [...dispatchIdleCallbacks]) {
    try {
      entry.fn()
    } catch {}
  }
}

function getOrCreateDomain(token: string | symbol): EventDomain {
  const existing = sharedEventDomains.get(token)
  if (existing !== undefined) return existing
  const created: EventDomain = {
    token,
    refs: 0,
    commitLocked: false,
    commitWaiters: [],
    flushingSync: false,
    pendingSyncHead: 0,
    pendingSyncWork: [],
    syncListeners: new Set(),
    bridgeAdmittedCallbacks: new Set(),
    admittedSyncCallbacks: new Set(),
    publishedSyncCallbacks: new Set(),
    sequenceListeners: new Set(),
    durableWakeups: new Map(),
  }
  sharedEventDomains.set(token, created)
  return created
}

export const latestSequence = Effect.fn("EventV2.latestSequence")(function* (
  db: Database.Interface["db"],
  aggregateID: string,
) {
  const row = yield* db
    .select({ seq: EventSequenceTable.seq })
    .from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, aggregateID))
    .get()
    .pipe(Effect.orDie)
  return row?.seq ?? -1
})

export type SerializedEvent = {
  readonly id: ID
  readonly type: string
  readonly seq: number
  readonly aggregateID: string
  readonly data: Record<string, unknown>
}

export class InvalidDurableEventError extends Schema.TaggedErrorClass<InvalidDurableEventError>()(
  "EventV2.InvalidDurableEvent",
  {
    type: Schema.String,
    message: Schema.String,
  },
) {}

const decodeSerializedEvent = (event: SerializedEvent): Payload => {
  const definition = Durable.get(event.type)
  if (!definition?.durable) {
    throw new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` })
  }
  return {
    id: event.id,
    type: definition.type,
    durable: { aggregateID: event.aggregateID, seq: event.seq, version: definition.durable.version },
    data: Schema.decodeUnknownSync(definition.data)(event.data),
  }
}

export const readAggregate = Effect.fn("EventV2.readAggregate")(function* <A>(
  db: Database.Interface["db"],
  input: {
    readonly aggregateID: string
    readonly after?: number
    readonly limit: number
    readonly manifest: {
      readonly definitions: ReadonlyMap<string, Definition>
      readonly schema: Schema.Decoder<A, never>
    }
  },
) {
  const after = input.after ?? -1
  const rows = yield* db
    .select()
    .from(EventTable)
    .where(
      and(
        eq(EventTable.aggregate_id, input.aggregateID),
        gt(EventTable.seq, after),
        inArray(EventTable.type, Array.from(input.manifest.definitions.keys())),
      ),
    )
    .orderBy(asc(EventTable.seq))
    .limit(input.limit + 1)
    .all()
    .pipe(Effect.orDie)
  const page = rows.slice(0, input.limit)
  const decode = Schema.decodeUnknownSync(input.manifest.schema)
  const events = page.map((event) =>
    decode({
      id: event.id,
      type: input.manifest.definitions.get(event.type)?.type ?? event.type,
      durable: {
        aggregateID: event.aggregate_id,
        seq: event.seq,
        version: input.manifest.definitions.get(event.type)?.durable?.version,
      },
      data: event.data,
    }),
  )
  return {
    events,
    hasMore: rows.length > input.limit,
  }
})

export class SubscriberOverflowError extends Schema.TaggedErrorClass<SubscriberOverflowError>()(
  "EventV2.SubscriberOverflow",
  { capacity: Schema.Int },
) {}

export const define = Event.define
export const versionedType = Event.versionedType

export interface PublishOptions {
  readonly id?: ID
  readonly metadata?: Record<string, unknown>
  readonly location?: Location.Ref
  /** Local operational projection committed atomically with a new durable event. Not replayed or serialized. */
  readonly commit?: (seq: number) => Effect.Effect<void>
}

export interface PublishSyncOptions {
  readonly id?: ID
  readonly metadata?: Record<string, unknown>
  readonly location?: Location.Ref
}

export interface Interface {
  readonly publish: <D extends Definition>(
    definition: D,
    data: Data<D>,
    options?: PublishOptions,
  ) => Effect.Effect<Payload<D>>
  readonly publishSync: <D extends Definition>(
    definition: D,
    data: Data<D>,
    options?: PublishSyncOptions,
  ) => Payload<D>
  readonly subscribe: <D extends Definition>(definition: D) => Stream.Stream<Payload<D>>
  readonly all: () => Stream.Stream<Payload>
  readonly durable: (input: { readonly aggregateID: string; readonly after?: number }) => Stream.Stream<Payload>
  /** @deprecated Use `all()` and consume the returned stream. */
  readonly listen: (listener: Subscriber) => Effect.Effect<Unsubscribe>
  readonly listenLocalSync?: (fn: (event: Payload) => void, onEnd?: () => void) => () => void
  readonly listenSync: (fn: (event: Payload) => void) => () => void
  readonly onBridgeAdmittedSync?: (fn: (event: Payload) => void) => () => void
  readonly onAdmittedSync?: (fn: (event: Payload) => void, opts?: { readonly priority?: boolean }) => () => void
  readonly onPublishedSync: (fn: (event: Payload) => void) => () => void
  readonly onSequenceChange: (fn: (aggregateID: string, nextSeq: number, prevSeq: number) => void) => () => void
  readonly runOrderedSync: (run: () => void) => void
  readonly reserveOrderedSync?: () => { readonly resolve: (run?: () => void) => void }
  readonly project: <D extends Definition>(definition: D, projector: Subscriber<D>) => Effect.Effect<void>
  readonly replay: (
    event: SerializedEvent,
    options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
  ) => Effect.Effect<void>
  readonly replayAll: (
    events: SerializedEvent[],
    options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
  ) => Effect.Effect<string | undefined>
  readonly remove: (aggregateID: string) => Effect.Effect<void>
  readonly claim: (aggregateID: string, ownerID: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Event") {}

export const allBounded = (events: Interface, capacity: number) =>
  Effect.gen(function* () {
    const queue = yield* Queue.dropping<Payload, SubscriberOverflowError | Cause.Done>(capacity)
    if (events.listenLocalSync !== undefined) {
      const off = events.listenLocalSync(
        (event) => {
          if (!Queue.offerUnsafe(queue, event)) {
            Queue.failCauseUnsafe(queue, Cause.fail(new SubscriberOverflowError({ capacity })))
          }
        },
        () => {
          Queue.endUnsafe(queue)
        },
      )
      yield* Effect.addFinalizer(() => Effect.sync(off).pipe(Effect.andThen(Queue.shutdown(queue)), Effect.asVoid))
      return Stream.fromQueue(queue)
    }
    const unsubscribe = yield* events.listen((event) =>
      Queue.offer(queue, event).pipe(
        Effect.flatMap((accepted) =>
          accepted ? Effect.void : Queue.fail(queue, new SubscriberOverflowError({ capacity })).pipe(Effect.asVoid),
        ),
      ),
    )
    yield* Effect.addFinalizer(() => unsubscribe.pipe(Effect.andThen(Queue.shutdown(queue)), Effect.asVoid))
    return Stream.fromQueue(queue)
  })

export interface LayerOptions {
  readonly beforeAggregateRead?: (aggregateID: string) => Effect.Effect<void>
}

export const layerWith = (options?: LayerOptions) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const database = yield* Database.Service
      const db = database.db
      const domainKey = databaseDomainKey(db.$client)
      const domainToken = resolveClientToken(db.$client)

      const allSubscribers = new Set<LocalAllSink>()
      const typedSubscribers = new Map<string, Set<DrainGuard.SyncChannel<Payload>>>()
      const localSubs: LocalEventSubs = { allSubscribers, typedSubscribers }
      const localSyncListeners = new Set<{ readonly fn: (event: Payload) => void }>()
      const localBridgeAdmittedCallbacks = new Set<{ readonly fn: (event: Payload) => void }>()
      const localAdmittedCallbacks = new Set<{ readonly fn: (event: Payload) => void; readonly priority: boolean }>()
      const localPublishedCallbacks = new Set<{ readonly fn: (event: Payload) => void }>()
      const localSequenceListeners = new Set<{
        readonly fn: (aggregateID: string, nextSeq: number, prevSeq: number) => void
      }>()
      const localDurableWakeups = new Map<string, Set<PubSub.PubSub<void>>>()
      const projectors = new Map<string, Subscriber[]>()
      // TODO: Bind durable projectors to exact type+version before supporting incompatible historical payloads.
      const listeners = new Array<Subscriber>()
      let layerDisposed = false

      const domain = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const dom = getOrCreateDomain(domainToken)
          dom.refs += 1
          return dom
        }),
        (dom) =>
          Effect.gen(function* () {
            const wakesToShutdown: Array<PubSub.PubSub<void>> = []
            layerDisposed = true
            for (const entry of localSyncListeners) dom.syncListeners.delete(entry)
            localSyncListeners.clear()
            for (const entry of localBridgeAdmittedCallbacks) dom.bridgeAdmittedCallbacks.delete(entry)
            localBridgeAdmittedCallbacks.clear()
            for (const entry of localAdmittedCallbacks) dom.admittedSyncCallbacks.delete(entry)
            localAdmittedCallbacks.clear()
            for (const entry of localPublishedCallbacks) dom.publishedSyncCallbacks.delete(entry)
            localPublishedCallbacks.clear()
            for (const entry of localSequenceListeners) dom.sequenceListeners.delete(entry)
            localSequenceListeners.clear()
            for (const [aggregateID, wakes] of localDurableWakeups) {
              const domainWakes = dom.durableWakeups.get(aggregateID)
              for (const wake of wakes) {
                domainWakes?.delete(wake)
                wakesToShutdown.push(wake)
              }
              if (domainWakes?.size === 0) dom.durableWakeups.delete(aggregateID)
            }
            localDurableWakeups.clear()
            for (const ch of [...allSubscribers]) {
              try {
                ch.end()
              } catch {}
            }
            allSubscribers.clear()
            for (const set of typedSubscribers.values()) {
              for (const ch of [...set]) {
                try {
                  ch.end()
                } catch {}
              }
            }
            typedSubscribers.clear()
            dom.refs -= 1
            if (dom.refs <= 0 && sharedEventDomains.get(domainToken) === dom) {
              sharedEventDomains.delete(domainToken)
            }
            yield* Effect.forEach(wakesToShutdown, PubSub.shutdown, { discard: true })
          }).pipe(Effect.asVoid),
      )

      const hasOwnSqlTransaction: Effect.Effect<boolean> = Effect.serviceOption(db.$client.transactionService).pipe(
        Effect.map(Option.isSome),
      )

      function releaseCommitLock(): void {
        while (domain.commitWaiters.length > 0) {
          const next = domain.commitWaiters.shift()!
          if (next.cancelled || next.fiber.pollUnsafe() !== undefined) continue
          next.dispatcher.scheduleTask(() => {
            if (next.cancelled || next.fiber.pollUnsafe() !== undefined) {
              releaseCommitLock()
              return
            }
            next.grant()
          }, 0)
          return
        }
        domain.commitLocked = false
      }

      function withCommitLock<A>(
        body: (txEntered: { value: boolean }) => Effect.Effect<A>,
        outerRestore?: <X, E, R>(effect: Effect.Effect<X, E, R>) => Effect.Effect<X, E, R>,
      ): Effect.Effect<A> {
        const runWithRestore = (restore: <X, E, R>(effect: Effect.Effect<X, E, R>) => Effect.Effect<X, E, R>) =>
          Effect.withFiber((selfFiber) => {
            let acquired = false
            const txEntered = { value: false }
            const acquire = Effect.suspend(() => {
              if (!domain.commitLocked && domain.commitWaiters.length === 0) {
                domain.commitLocked = true
                acquired = true
                return Effect.void
              }
              return restore(
                Effect.callback<void>((resume) => {
                  if (!domain.commitLocked && domain.commitWaiters.length === 0) {
                    domain.commitLocked = true
                    acquired = true
                    resume(Effect.void)
                    return
                  }
                  const entry: CommitWaiter = {
                    grant: () => {
                      acquired = true
                      resume(Effect.void)
                    },
                    dispatcher: selfFiber.currentDispatcher,
                    fiber: selfFiber,
                    cancelled: false,
                  }
                  domain.commitWaiters.push(entry)
                  return Effect.sync(() => {
                    entry.cancelled = true
                    const idx = domain.commitWaiters.indexOf(entry)
                    if (idx >= 0) domain.commitWaiters.splice(idx, 1)
                  })
                }),
              )
            })
            return Effect.gen(function* () {
              yield* acquire
              return yield* body(txEntered).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true))
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (acquired) {
                    acquired = false
                    releaseCommitLock()
                  }
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (txEntered.value) {
                    txEntered.value = false
                    activeCommitTxDepth -= 1
                    notifyDispatchIdle()
                  }
                }),
              ),
            )
          })
        return outerRestore !== undefined ? runWithRestore(outerRestore) : Effect.uninterruptibleMask(runWithRestore)
      }

      function notifySequenceChange(aggregateID: string, nextSeq: number, prevSeq: number): void {
        for (const entry of [...domain.sequenceListeners]) {
          try {
            entry.fn(aggregateID, nextSeq, prevSeq)
          } catch {}
        }
      }

      function enqueueSyncEvent(event: Payload, publishToBus: boolean): void {
        // When a retiring lease publishes after its own EventV2 layer has disposed, route through
        // the live replacement domain for the same database token if one has opened.
        const targetDomain = layerDisposed ? (sharedEventDomains.get(domainToken) ?? domain) : domain
        // Reserve domain queue position BEFORE invoking admission callbacks and hold
        // flushingSync so reentrant publishes inside admission callbacks queue strictly behind
        // this event while priority bridge reservations run ahead of external observers.
        targetDomain.pendingSyncWork.push({ _tag: "event", event, publishToBus, owner: localSubs })
        if (
          publishToBus &&
          (targetDomain.bridgeAdmittedCallbacks.size > 0 || targetDomain.admittedSyncCallbacks.size > 0)
        ) {
          const prevFlushing = targetDomain.flushingSync
          targetDomain.flushingSync = true
          activeSyncDrainDepth += 1
          try {
            // Dedicated internal bridge reservation phase precedes all externally selectable priorities.
            for (const entry of [...targetDomain.bridgeAdmittedCallbacks]) {
              try {
                entry.fn(event)
              } catch {}
            }
            const list = [...targetDomain.admittedSyncCallbacks]
            for (const entry of list) {
              if (!entry.priority) continue
              try {
                entry.fn(event)
              } catch {}
            }
            for (const entry of list) {
              if (entry.priority) continue
              try {
                entry.fn(event)
              } catch {}
            }
          } finally {
            targetDomain.flushingSync = prevFlushing
            activeSyncDrainDepth -= 1
          }
        }
        drainSyncWork(targetDomain)
      }

      function commitDurableEvent(
        definition: Definition,
        event: Payload,
        input?: {
          readonly seq: number
          readonly aggregateID: string
          readonly ownerID?: string
          readonly strictOwner?: boolean
        },
        commit?: (seq: number) => Effect.Effect<void>,
        publishToBus = false,
        ambient?: unknown,
      ): Effect.Effect<{ readonly aggregateID: string; readonly seq: number; readonly payload: Payload } | undefined> {
        return Effect.gen(function* () {
          const durable = definition?.durable
          if (!durable) return undefined
          const aggregateID = (event.data as Record<string, unknown>)[durable.aggregate]
          if (typeof aggregateID !== "string") {
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: event.type,
                message: `Expected string aggregate field ${durable.aggregate}`,
              }),
            )
          }
          if (input && input.aggregateID !== aggregateID) {
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: event.type,
                message: `Aggregate mismatch: expected ${input.aggregateID}, got ${aggregateID}`,
              }),
            )
          }
          if ((yield* hasOwnSqlTransaction) || (yield* DrainGuard.hasAmbientSqlTransaction)) {
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: event.type,
                message: "Durable EventV2.publish cannot run inside an active SQLite transaction, projector, or commit hook",
              }),
            )
          }
          const list = projectors.get(event.type) ?? []
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const committed = yield* withCommitLock(
                (txEntered) =>
                  Effect.gen(function* () {
                    const txResult = yield* db
                      .transaction(
                        () =>
                          Effect.gen(function* () {
                            txEntered.value = true
                            activeCommitTxDepth += 1
                            const row = yield* db
                              .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
                              .from(EventSequenceTable)
                              .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                              .get()
                              .pipe(Effect.orDie)
                            const latest = row?.seq ?? -1
                            const encoded = Schema.encodeUnknownSync(definition.data)(event.data) as Record<
                              string,
                              unknown
                            >
                            if (input?.strictOwner && row?.ownerID && row.ownerID !== input.ownerID) {
                              return yield* Effect.die(
                                new InvalidDurableEventError({
                                  type: event.type,
                                  message: `Replay owner mismatch for aggregate ${aggregateID}: expected ${row.ownerID}, got ${input.ownerID ?? "none"}`,
                                }),
                              )
                            }
                            if (input && input.seq <= latest) {
                              const stored = yield* db
                                .select()
                                .from(EventTable)
                                .where(and(eq(EventTable.aggregate_id, aggregateID), eq(EventTable.seq, input.seq)))
                                .get()
                                .pipe(Effect.orDie)
                              if (
                                stored?.id === event.id &&
                                stored.type === versionedType(definition.type, durable.version) &&
                                isDeepStrictEqual(stored.data, encoded)
                              ) {
                                if (input.ownerID && row?.ownerID == null) {
                                  yield* db
                                    .update(EventSequenceTable)
                                    .set({ owner_id: input.ownerID })
                                    .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                                    .run()
                                    .pipe(Effect.orDie)
                                }
                                return undefined
                              }
                              return yield* Effect.die(
                                new InvalidDurableEventError({
                                  type: event.type,
                                  message: `Replay diverged at aggregate ${aggregateID} sequence ${input.seq}`,
                                }),
                              )
                            }
                            if (input && row?.ownerID && row.ownerID !== input.ownerID) {
                              return undefined
                            }
                            const seq = input?.seq ?? latest + 1
                            if (input && seq !== latest + 1) {
                              return yield* Effect.die(
                                new InvalidDurableEventError({
                                  type: event.type,
                                  message: `Sequence mismatch for aggregate ${aggregateID}: expected ${latest + 1}, got ${seq}`,
                                }),
                              )
                            }
                            const stored = yield* db
                              .select({ aggregateID: EventTable.aggregate_id, seq: EventTable.seq })
                              .from(EventTable)
                              .where(eq(EventTable.id, event.id))
                              .get()
                              .pipe(Effect.orDie)
                            if (stored) {
                              return yield* Effect.die(
                                new InvalidDurableEventError({
                                  type: event.type,
                                  message: `Event ${event.id} already exists at aggregate ${stored.aggregateID} sequence ${stored.seq}`,
                                }),
                              )
                            }
                            const projected = {
                              ...event,
                              durable: { aggregateID, seq, version: durable.version },
                            } as Payload
                            for (const projector of list) {
                              yield* projector(projected)
                            }
                            if (commit) yield* commit(seq)
                            yield* db
                              .insert(EventSequenceTable)
                              .values([{ aggregate_id: aggregateID, seq, owner_id: input?.ownerID }])
                              .onConflictDoUpdate({
                                target: EventSequenceTable.aggregate_id,
                                set: {
                                  seq,
                                  ...(input?.ownerID && row?.ownerID == null ? { owner_id: input.ownerID } : {}),
                                },
                              })
                              .run()
                              .pipe(Effect.orDie)
                            yield* db
                              .insert(EventTable)
                              .values([
                                {
                                  id: event.id,
                                  aggregate_id: aggregateID,
                                  seq,
                                  type: versionedType(definition.type, durable.version),
                                  data: encoded,
                                },
                              ])
                              .run()
                              .pipe(Effect.orDie)
                            return { aggregateID, seq, prevSeq: latest }
                          }),
                        { behavior: "immediate" },
                      )
                      .pipe(Effect.orDie)
                    if (txResult === undefined) return undefined
                    const committedPayload = {
                      ...event,
                      durable: { aggregateID: txResult.aggregateID, seq: txResult.seq, version: durable.version },
                    } as Payload
                    if (ambient !== undefined) payloadAmbient.set(committedPayload, ambient)
                    enqueueSyncEvent(committedPayload, publishToBus)
                    notifySequenceChange(txResult.aggregateID, txResult.seq, txResult.prevSeq)
                    return { aggregateID: txResult.aggregateID, seq: txResult.seq, payload: committedPayload }
                  }),
                restore,
              )
              if (committed !== undefined) {
                yield* Effect.forEach(
                  [...(domain.durableWakeups.get(committed.aggregateID) ?? [])],
                  (wake) => PubSub.publish(wake, undefined),
                  { discard: true },
                ).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, false))
              }
              return committed
            }),
          )
        })
      }

      const observe = (event: Payload, observer: (event: Payload) => Effect.Effect<void>) =>
        Effect.suspend(() => observer(event)).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.logError("Event listener failed", { eventID: event.id, eventType: event.type, cause }),
          ),
        )

      function notify(event: Payload, isolateListeners: boolean, alreadyQueuedSync = false): Effect.Effect<void> {
        return Effect.gen(function* () {
          if (!alreadyQueuedSync) enqueueSyncEvent(event, true)
          const deferred = yield* DeferredPostCommitListeners
          if (deferred !== undefined && !deferred.closed && deferred.writerFiber?.pollUnsafe() === undefined) {
            for (const listener of [...listeners]) {
              deferred.items.push({
                event,
                isolateListeners,
                flush: () =>
                  Effect.suspend(() => {
                    if (!listeners.includes(listener)) return Effect.void
                    return isolateListeners ? observe(event, listener) : listener(event)
                  }).pipe(
                    Effect.provideService(Scheduler.PreventSchedulerYield, false),
                    Effect.provideService(DeferredPostCommitListeners, undefined),
                  ),
              })
            }
            return
          }
          yield* Effect.forEach(
            listeners,
            (listener) => (isolateListeners ? observe(event, listener) : listener(event)),
            { discard: true },
          ).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, false))
        })
      }

      function publishEvent<D extends Definition>(definition: D, event: Payload<D>, commit?: PublishOptions["commit"]) {
        return Effect.gen(function* () {
          const ambient = yield* PublishAmbient
          if (!definition?.durable && commit) {
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: event.type,
                message: "Local commit hooks require a durable event",
              }),
            )
          }
          if (definition?.durable) {
            const committed = yield* commitDurableEvent(definition, event as Payload, undefined, commit, true, ambient)
            if (committed !== undefined) {
              yield* notify(committed.payload, true, true)
              return committed.payload as Payload<D>
            }
            return event
          }
          if (ambient !== undefined) payloadAmbient.set(event as Payload, ambient)
          yield* notify(event as Payload, false, false)
          return event
        })
      }

      function publish<D extends Definition>(definition: D, data: Data<D>, options?: PublishOptions) {
        return Effect.gen(function* () {
          const serviceLocation = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
          const location =
            options?.location ??
            (serviceLocation
              ? { directory: serviceLocation.directory, workspaceID: serviceLocation.workspaceID }
              : undefined)
          return yield* publishEvent(
            definition,
            {
              id: options?.id ?? ID.create(),
              ...(options?.metadata ? { metadata: options.metadata } : {}),
              type: definition.type,
              ...(location ? { location } : {}),
              data,
            } as Payload<D>,
            options?.commit,
          )
        })
      }

      function publishSync<D extends Definition>(definition: D, data: Data<D>, options?: PublishSyncOptions): Payload<D> {
        if (definition.durable !== undefined) {
          throw new InvalidDurableEventError({
            type: definition.type,
            message: "EventV2.publishSync does not accept durable event definitions",
          })
        }
        const event = {
          id: options?.id ?? ID.create(),
          ...(options?.metadata ? { metadata: options.metadata } : {}),
          type: definition.type,
          ...(options?.location ? { location: options.location } : {}),
          data,
        } as Payload<D>
        enqueueSyncEvent(event as Payload, true)
        return event
      }

      function replay(
        event: SerializedEvent,
        options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
      ) {
        return Effect.gen(function* () {
          const definition = Durable.get(event.type)
          if (!definition?.durable) {
            return yield* Effect.die(
              new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` }),
            )
          }
          const ambient = yield* PublishAmbient
          const payload = {
            id: event.id,
            type: definition.type,
            data: Schema.decodeUnknownSync(definition.data)(event.data),
          } as Payload
          const committed = yield* commitDurableEvent(
            definition,
            payload,
            {
              seq: event.seq,
              aggregateID: event.aggregateID,
              ownerID: options?.ownerID,
              strictOwner: options?.strictOwner,
            },
            undefined,
            Boolean(options?.publish),
            ambient,
          )
          if (committed !== undefined && options?.publish) {
            yield* notify(committed.payload, true, true)
          }
        })
      }

      function replayAll(
        events: SerializedEvent[],
        options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
      ) {
        return Effect.gen(function* () {
          const source = events[0]?.aggregateID
          if (!source) return undefined
          if (events.some((event) => event.aggregateID !== source)) {
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: events[0]?.type ?? "unknown",
                message: "Replay events must belong to the same aggregate",
              }),
            )
          }
          const start = events[0]?.seq ?? 0
          for (const [index, event] of events.entries()) {
            const seq = start + index
            if (event.seq !== seq) {
              return yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: `Replay sequence mismatch at index ${index}: expected ${seq}, got ${event.seq}`,
                }),
              )
            }
          }
          for (const event of events) {
            yield* replay(event, options)
          }
          return source
        })
      }

      function remove(aggregateID: string): Effect.Effect<void> {
        return Effect.gen(function* () {
          if ((yield* hasOwnSqlTransaction) || (yield* DrainGuard.hasAmbientSqlTransaction)) {
            return yield* Effect.die(
              new InvalidDurableEventError({
                type: "event.remove",
                message: "EventV2.remove cannot run inside an active SQLite transaction",
              }),
            )
          }
          yield* withCommitLock((txEntered) =>
            Effect.gen(function* () {
              const prevSeq = yield* db
                .transaction(
                  () =>
                    Effect.gen(function* () {
                      txEntered.value = true
                      activeCommitTxDepth += 1
                      const existing = yield* db
                        .select({ seq: EventSequenceTable.seq })
                        .from(EventSequenceTable)
                        .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                        .get()
                      yield* db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).run()
                      yield* db.delete(EventTable).where(eq(EventTable.aggregate_id, aggregateID)).run()
                      return existing?.seq
                    }),
                  { behavior: "immediate" },
                )
                .pipe(Effect.orDie)
              if (prevSeq !== undefined) notifySequenceChange(aggregateID, -1, prevSeq)
            }),
          )
        })
      }

      function claim(aggregateID: string, ownerID: string) {
        return db
          .update(EventSequenceTable)
          .set({ owner_id: ownerID })
          .where(eq(EventSequenceTable.aggregate_id, aggregateID))
          .run()
          .pipe(Effect.orDie)
      }

      const subscribe = <D extends Definition>(definition: D): Stream.Stream<Payload<D>> =>
        Stream.unwrap(
          Effect.acquireRelease(
            Effect.sync(() => {
              const ch = DrainGuard.makeSyncChannel<Payload>()
              if (layerDisposed) {
                ch.end()
                return ch
              }
              const set = typedSubscribers.get(definition.type) ?? new Set<DrainGuard.SyncChannel<Payload>>()
              set.add(ch)
              typedSubscribers.set(definition.type, set)
              return ch
            }),
            (ch) =>
              Effect.sync(() => {
                const set = typedSubscribers.get(definition.type)
                set?.delete(ch)
                if (set?.size === 0) typedSubscribers.delete(definition.type)
                ch.end()
              }),
          ).pipe(Effect.map((ch) => ch.toStream())),
        ).pipe(Stream.map((event) => event as Payload<D>))

      const streamAll = (): Stream.Stream<Payload> =>
        Stream.unwrap(
          Effect.acquireRelease(
            Effect.sync(() => {
              const ch = DrainGuard.makeSyncChannel<Payload>()
              if (layerDisposed) {
                ch.end()
                return ch
              }
              allSubscribers.add(ch)
              return ch
            }),
            (ch) =>
              Effect.sync(() => {
                allSubscribers.delete(ch)
                ch.end()
              }),
          ).pipe(Effect.map((ch) => ch.toStream())),
        )

      const readAfter = (aggregateID: string, after: number) =>
        (options?.beforeAggregateRead?.(aggregateID) ?? Effect.void).pipe(
          Effect.andThen(
            db
              .select()
              .from(EventTable)
              .where(and(eq(EventTable.aggregate_id, aggregateID), gt(EventTable.seq, after)))
              .orderBy(asc(EventTable.seq))
              .all(),
          ),
          Effect.orDie,
          Effect.map((rows) =>
            rows.map((event) =>
              decodeSerializedEvent({
                id: event.id,
                aggregateID: event.aggregate_id,
                seq: event.seq,
                type: event.type,
                data: event.data,
              }),
            ),
          ),
        )

      const subscribeDurable = (aggregateID: string) =>
        Effect.gen(function* () {
          const wake = yield* PubSub.sliding<void>(1)
          const subscription = yield* PubSub.subscribe(wake)
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              if (layerDisposed) return
              const localWakes = localDurableWakeups.get(aggregateID) ?? new Set<PubSub.PubSub<void>>()
              localWakes.add(wake)
              localDurableWakeups.set(aggregateID, localWakes)
              const domWakes = domain.durableWakeups.get(aggregateID) ?? new Set<PubSub.PubSub<void>>()
              domWakes.add(wake)
              domain.durableWakeups.set(aggregateID, domWakes)
            }),
            () =>
              Effect.sync(() => {
                const localWakes = localDurableWakeups.get(aggregateID)
                localWakes?.delete(wake)
                if (localWakes?.size === 0) localDurableWakeups.delete(aggregateID)
                const domWakes = domain.durableWakeups.get(aggregateID)
                domWakes?.delete(wake)
                if (domWakes?.size === 0) domain.durableWakeups.delete(aggregateID)
              }).pipe(Effect.andThen(PubSub.shutdown(wake)), Effect.asVoid),
          )
          if (layerDisposed) yield* PubSub.shutdown(wake)
          return subscription
        })

      const durable = (input: { readonly aggregateID: string; readonly after?: number }): Stream.Stream<Payload> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const wakes = yield* subscribeDurable(input.aggregateID)
            let sequence = input.after ?? -1
            const read = Effect.suspend(() => readAfter(input.aggregateID, sequence)).pipe(
              Effect.tap((events) =>
                Effect.sync(() => {
                  sequence = events.at(-1)?.durable?.seq ?? sequence
                }),
              ),
            )
            const historical = yield* read
            const live = Stream.fromSubscription(wakes).pipe(
              Stream.mapEffect(() => read),
              Stream.flattenIterable,
            )
            return Stream.concat(Stream.fromIterable(historical), live)
          }),
        )

      const listen = (listener: Subscriber): Effect.Effect<Unsubscribe> =>
        Effect.sync(() => {
          listeners.push(listener)
          return Effect.sync(() => {
            const index = listeners.indexOf(listener)
            if (index >= 0) listeners.splice(index, 1)
          })
        })

      const listenLocalSync = (fn: (event: Payload) => void, onEnd?: () => void): (() => void) => {
        if (layerDisposed) {
          try {
            onEnd?.()
          } catch {}
          return () => {}
        }
        const ch: LocalAllSink = {
          offer: fn,
          end: () => {
            try {
              onEnd?.()
            } catch {}
          },
        }
        allSubscribers.add(ch)
        return () => {
          allSubscribers.delete(ch)
        }
      }

      const listenSync = (fn: (event: Payload) => void): (() => void) => {
        const entry: { readonly fn: (event: Payload) => void } = { fn }
        if (!layerDisposed) {
          localSyncListeners.add(entry)
          domain.syncListeners.add(entry)
        }
        return () => {
          localSyncListeners.delete(entry)
          domain.syncListeners.delete(entry)
        }
      }

      const onBridgeAdmittedSync = (fn: (event: Payload) => void): (() => void) => {
        const entry: { readonly fn: (event: Payload) => void } = { fn }
        if (!layerDisposed) {
          localBridgeAdmittedCallbacks.add(entry)
          domain.bridgeAdmittedCallbacks.add(entry)
        }
        return () => {
          localBridgeAdmittedCallbacks.delete(entry)
          domain.bridgeAdmittedCallbacks.delete(entry)
        }
      }

      const onAdmittedSync = (
        fn: (event: Payload) => void,
        opts?: { readonly priority?: boolean },
      ): (() => void) => {
        const entry: { readonly fn: (event: Payload) => void; readonly priority: boolean } = {
          fn,
          priority: opts?.priority === true,
        }
        if (!layerDisposed) {
          localAdmittedCallbacks.add(entry)
          domain.admittedSyncCallbacks.add(entry)
        }
        return () => {
          localAdmittedCallbacks.delete(entry)
          domain.admittedSyncCallbacks.delete(entry)
        }
      }

      const onPublishedSync = (fn: (event: Payload) => void): (() => void) => {
        const entry: { readonly fn: (event: Payload) => void } = { fn }
        if (!layerDisposed) {
          localPublishedCallbacks.add(entry)
          domain.publishedSyncCallbacks.add(entry)
        }
        return () => {
          localPublishedCallbacks.delete(entry)
          domain.publishedSyncCallbacks.delete(entry)
        }
      }

      const onSequenceChange = (fn: (aggregateID: string, nextSeq: number, prevSeq: number) => void): (() => void) => {
        const entry: { readonly fn: (aggregateID: string, nextSeq: number, prevSeq: number) => void } = { fn }
        if (!layerDisposed) {
          localSequenceListeners.add(entry)
          domain.sequenceListeners.add(entry)
        }
        return () => {
          localSequenceListeners.delete(entry)
          domain.sequenceListeners.delete(entry)
        }
      }

      const runOrderedSync = (run: () => void): void => {
        domain.pendingSyncWork.push({ _tag: "task", run })
        drainSyncWork(domain)
      }

      const reserveOrderedSync = (): { readonly resolve: (run?: () => void) => void } => reserveOrderedSyncOn(domain)

      const project = <D extends Definition>(definition: D, projector: Subscriber<D>): Effect.Effect<void> =>
        Effect.sync(() => {
          const list = projectors.get(definition.type) ?? []
          list.push((event) => projector(event as Payload<D>))
          projectors.set(definition.type, list)
        })

      const service = Service.of({
        publish,
        publishSync,
        subscribe,
        all: streamAll,
        durable,
        listen,
        listenLocalSync,
        listenSync,
        onBridgeAdmittedSync,
        onAdmittedSync,
        onPublishedSync,
        onSequenceChange,
        runOrderedSync,
        reserveOrderedSync,
        project,
        replay,
        replayAll,
        remove,
        claim,
      })
      eventDomainTokens.set(service, domainToken)
      eventDomainKeys.set(service, domainKey)
      return service
    }),
  )

const layer = layerWith()
export const node = makeGlobalNode({ service: Service, layer: layer, deps: [Database.node] })
