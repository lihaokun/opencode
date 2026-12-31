// domain-shared EventV2Bridge with strict FIFO queuing, ambient routing, and native fanout
export * as EventV2Bridge from "./event-v2-bridge"

import { Context, Effect, Fiber, Layer, Option, Schema, Scope } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { DrainGuard } from "@opencode-ai/core/drain-guard"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionEvent } from "@opencode-ai/schema/session-event"
import { SessionTreeActivityEvent } from "@opencode-ai/schema/session-tree-activity-event"
import {
  EVENT_V2_BRIDGE,
  GlobalBus,
  type GlobalEvent,
  cloneFrozenJson,
  createBridgedFrame,
  frameDomainOf,
  isBridgedFrame,
  snapshotNativeFrame,
  tagFrameDomain,
} from "@/bus/global"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { EventManifest } from "@/event-manifest"

export { EVENT_V2_BRIDGE, frameDomainOf, isBridgedFrame, snapshotNativeFrame, tagFrameDomain } from "@/bus/global"

export const SessionMovedRouting = Schema.Struct({
  location: Location.Ref,
})

export type ResolvedRouting = {
  readonly directory?: string
  readonly project?: string
  readonly workspace?: string
}

type AmbientRouting = {
  readonly directory?: string
  readonly project?: string
  readonly workspace?: string
}

type EventBridgeDomain = {
  refs: number
  readonly resolvedRoutings: WeakMap<EventV2.Payload, ResolvedRouting>
  readonly enqueuedEvents: WeakSet<EventV2.Payload>
  readonly pendingSlots: Map<EventV2.Payload, { readonly fill: (frames: ReadonlyArray<GlobalEvent>) => void }>
  readonly cleanupDomainIfIdle: () => void
}

type NativeFanoutGroup = {
  readonly listeners: Set<{ readonly fn: (frame: GlobalEvent) => void; readonly events: EventV2.Interface }>
  readonly offBus: () => void
}

const bridgeDomains = new Map<string | symbol, EventBridgeDomain>()
const nativeFanouts = new Map<string | symbol, NativeFanoutGroup>()
const directDataEncoders = new WeakMap<EventV2.Definition, (input: unknown) => Option.Option<unknown>>()
const directDataSnapshots = new WeakMap<
  EventV2.Payload,
  { readonly ok: true; readonly value: unknown } | { readonly ok: false }
>()

export class Service extends Context.Service<Service, EventV2.Interface>()("@opencode/EventV2Bridge") {}

function encodeRawDirectEventData(event: EventV2.Payload): unknown {
  if (event.type === SessionTreeActivityEvent.Activity.type) return event.data
  const def =
    event.durable !== undefined
      ? EventManifest.Durable.get(EventV2.versionedType(event.type, event.durable.version))
      : EventManifest.Latest.get(event.type)
  if (!def) return event.data
  const cached = directDataEncoders.get(def)
  const encode = cached ?? Schema.encodeUnknownOption(def.data)
  if (cached === undefined) directDataEncoders.set(def, encode)
  return Option.getOrElse(encode(event.data), () => event.data)
}

const FAILED_WIRE_SNAPSHOT: { readonly ok: false } = Object.freeze({ ok: false })
const EMPTY_ROUTING: ResolvedRouting = Object.freeze({})

function snapshotWireData(value: unknown): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  return cloneFrozenJson(value)
}

export function snapshotDirectEventData(
  event: EventV2.Payload,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const cached = directDataSnapshots.get(event)
  if (cached !== undefined) return cached
  let result: { readonly ok: true; readonly value: unknown } | { readonly ok: false }
  try {
    result = snapshotWireData(encodeRawDirectEventData(event))
  } catch {
    result = FAILED_WIRE_SNAPSHOT
  }
  directDataSnapshots.set(event, result)
  return result
}

export function encodeDirectEventData(event: EventV2.Payload): unknown {
  const snap = snapshotDirectEventData(event)
  return snap.ok ? snap.value : undefined
}

function readAmbientRouting(raw: unknown): AmbientRouting | undefined {
  try {
    if (typeof raw !== "object" || raw === null) return undefined
    const rec = raw as Record<string, unknown>
    const directory = rec.directory
    const project = rec.project
    const workspace = rec.workspace
    if (directory !== undefined && typeof directory !== "string") return undefined
    if (project !== undefined && typeof project !== "string") return undefined
    if (workspace !== undefined && typeof workspace !== "string") return undefined
    return {
      ...(directory !== undefined ? { directory } : {}),
      ...(project !== undefined ? { project } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
    }
  } catch {
    return undefined
  }
}

function readLocationRouting(routedLocation: unknown): ResolvedRouting {
  if (typeof routedLocation !== "object" || routedLocation === null) return {}
  let directory: string | undefined
  try {
    const rawDir: unknown = (routedLocation as { readonly directory?: unknown }).directory
    if (typeof rawDir === "string") directory = rawDir
  } catch {}
  let workspace: string | undefined
  try {
    const rawWs: unknown = (routedLocation as { readonly workspaceID?: unknown }).workspaceID
    if (typeof rawWs === "string") workspace = rawWs
  } catch {}
  let project: string | undefined
  try {
    const rawProject: unknown = (routedLocation as { readonly project?: unknown }).project
    if (typeof rawProject === "object" && rawProject !== null) {
      const rawProjectId: unknown = (rawProject as { readonly id?: unknown }).id
      if (typeof rawProjectId === "string") project = rawProjectId
    }
  } catch {}
  return {
    ...(directory !== undefined ? { directory } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(project !== undefined ? { project } : {}),
  }
}

export function resolveRouting(events: EventV2.Interface, event: EventV2.Payload, encoded?: unknown): ResolvedRouting {
  try {
    if (typeof event !== "object" || event === null) return EMPTY_ROUTING
    const bd = bridgeDomains.get(EventV2.domainTokenOf(events))
    const hit = bd?.resolvedRoutings.get(event)
    if (hit !== undefined) return hit
    const ambient = readAmbientRouting(EventV2.publishAmbientOf(event))
    const routedLocation: unknown = (() => {
      try {
        const rawLocation: unknown = (event as { readonly location?: unknown }).location
        if (rawLocation !== undefined) return rawLocation
        const eventType: unknown = (event as { readonly type?: unknown }).type
        if (eventType !== SessionEvent.Moved.type) return undefined
        return Option.getOrUndefined(
          Schema.decodeUnknownOption(SessionMovedRouting)(encoded ?? encodeDirectEventData(event)),
        )?.location
      } catch {
        return undefined
      }
    })()
    const loc = readLocationRouting(routedLocation)
    const routing: ResolvedRouting = Object.freeze({
      directory: loc.directory ?? ambient?.directory,
      workspace: ambient?.workspace ?? loc.workspace,
      project: loc.project ?? ambient?.project,
    })
    if (bd !== undefined) bd.resolvedRoutings.set(event, routing)
    return routing
  } catch {
    return EMPTY_ROUTING
  }
}

export function onNativeEvent(events: EventV2.Interface, fn: (frame: GlobalEvent) => void): () => void {
  const token = EventV2.domainTokenOf(events)
  let group = nativeFanouts.get(token)
  if (group === undefined) {
    const listeners = new Set<{ readonly fn: (frame: GlobalEvent) => void; readonly events: EventV2.Interface }>()
    const prepareNativeDelivery = (
      frame: GlobalEvent | undefined,
      snapshotListeners?: ReadonlyArray<{ readonly fn: (frame: GlobalEvent) => void; readonly events: EventV2.Interface }>,
    ): (() => void) | undefined => {
      if (frame === undefined || isBridgedFrame(frame)) return undefined
      const frameDomain = frameDomainOf(frame)
      if (frameDomain !== undefined && frameDomain !== token) return undefined
      const snapshot = snapshotNativeFrame(frame)
      if (snapshot === undefined) return undefined
      if ((snapshot.payload as { readonly type?: unknown }).type === SessionTreeActivityEvent.Activity.type) {
        return undefined
      }
      const targets = snapshotListeners ?? [...listeners]
      return () => {
        for (const entry of targets) {
          if (!listeners.has(entry)) continue
          try {
            entry.fn(snapshot)
          } catch {}
        }
      }
    }
    const dispatchNative = (frame: GlobalEvent): boolean => {
      const first = listeners.values().next().value
      if (first === undefined) return false
      const run = prepareNativeDelivery(frame)
      if (run === undefined) return false
      first.events.runOrderedSync(run)
      return true
    }
    const offBus = GlobalBus.onBridgeSystemEvent(
      (frame) => {
        dispatchNative(frame)
      },
      (frame) => dispatchNative(frame),
      (frameDomain) => {
        if (frameDomain !== undefined && frameDomain !== token) return () => false
        const reservedListeners = [...listeners]
        const first = reservedListeners[0]
        if (first === undefined) return () => false
        const ticket =
          first.events.reserveOrderedSync !== undefined
            ? first.events.reserveOrderedSync()
            : {
                resolve: (run?: () => void) => {
                  if (run !== undefined) first.events.runOrderedSync(run)
                },
              }
        return (frame) => {
          ticket.resolve(prepareNativeDelivery(frame, reservedListeners))
          return true
        }
      },
    )
    group = { listeners, offBus }
    nativeFanouts.set(token, group)
  }
  const activeGroup = group
  const entry: { readonly fn: (frame: GlobalEvent) => void; readonly events: EventV2.Interface } = { fn, events }
  activeGroup.listeners.add(entry)
  return () => {
    if (!activeGroup.listeners.delete(entry)) return
    if (activeGroup.listeners.size === 0) {
      activeGroup.offBus()
      if (nativeFanouts.get(token) === activeGroup) nativeFanouts.delete(token)
    }
  }
}

function canFlushBridgeSync(fiber: Fiber.Fiber<unknown, unknown>): boolean {
  return (
    !EventV2.isSyncDrainActive() &&
    !EventV2.isCommitTxActive() &&
    !DrainGuard.isInRunnerHookSync(fiber) &&
    !DrainGuard.hasAmbientSqlTransactionSync(fiber)
  )
}

function buildBridgedFrames(
  event: EventV2.Payload,
  routing: ResolvedRouting,
  domainToken: string | symbol,
): ReadonlyArray<GlobalEvent> {
  const snap = snapshotDirectEventData(event)
  if (!snap.ok) return []
  const dir = routing.directory ?? (routing.workspace === undefined ? "global" : undefined)
  const envelope = {
    ...(dir !== undefined ? { directory: dir } : {}),
    ...(routing.workspace !== undefined ? { workspace: routing.workspace } : {}),
    ...(routing.project !== undefined ? { project: routing.project } : {}),
  }
  const mainFrame = createBridgedFrame({
    ...envelope,
    payload: { id: event.id, type: event.type, properties: snap.value },
    domainToken,
  })
  if (event.durable === undefined) return [mainFrame]
  const syncFrame = createBridgedFrame({
    ...envelope,
    payload: {
      id: event.id,
      type: "sync",
      syncEvent: {
        id: event.id,
        type: EventV2.versionedType(event.type, event.durable.version),
        seq: event.durable.seq,
        aggregateID: event.durable.aggregateID,
        data: snap.value,
      },
    },
    domainToken,
  })
  return [mainFrame, syncFrame]
}

function getOrCreateBridgeDomain(domainToken: string | symbol): EventBridgeDomain {
  const existing = bridgeDomains.get(domainToken)
  if (existing !== undefined) return existing

  const cleanupDomainIfIdle = (): void => {
    if (bd.refs > 0) return
    for (const slot of bd.pendingSlots.values()) slot.fill([])
    bd.pendingSlots.clear()
    if (bridgeDomains.get(domainToken) === bd) bridgeDomains.delete(domainToken)
  }

  const bd: EventBridgeDomain = {
    refs: 0,
    resolvedRoutings: new WeakMap(),
    enqueuedEvents: new WeakSet(),
    pendingSlots: new Map(),
    cleanupDomainIfIdle,
  }
  bridgeDomains.set(domainToken, bd)
  return bd
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const domainToken = EventV2.domainTokenOf(events)

    const layerScope = yield* Scope.Scope
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const domain = getOrCreateBridgeDomain(domainToken)
        domain.refs += 1
        const registerBridgeAdmit = events.onBridgeAdmittedSync ?? events.onAdmittedSync
        const offAdmittedBridge = registerBridgeAdmit?.((event) => {
          if (domain.enqueuedEvents.has(event) || domain.pendingSlots.has(event)) return
          domain.pendingSlots.set(event, GlobalBus.reserveOrdinarySlot())
        })
        const offSyncBridge = events.onPublishedSync((event) => {
          const slot = domain.pendingSlots.get(event)
          if (slot !== undefined) domain.pendingSlots.delete(event)
          let filled = false
          try {
            if (domain.enqueuedEvents.has(event)) return
            domain.enqueuedEvents.add(event)
            const routing = resolveRouting(events, event)
            const frames = buildBridgedFrames(event, routing, domainToken)
            if (slot !== undefined) {
              filled = true
              slot.fill(frames)
              return
            }
            for (const frame of frames) GlobalBus.enqueueDeferred(frame)
          } finally {
            if (slot !== undefined && !filled) slot.fill([])
          }
        })
        const entry = { domain, offAdmittedBridge, offSyncBridge }
        yield* Scope.addFinalizer(
          layerScope,
          Effect.withFiber((fiber) =>
            Effect.sync(() => {
              entry.offAdmittedBridge?.()
              entry.offSyncBridge()
              entry.domain.refs -= 1
              entry.domain.cleanupDomainIfIdle()
              if (canFlushBridgeSync(fiber)) GlobalBus.flushDeferred()
            }),
          ),
        )
        return domain
      }),
    )

    const withAmbientRouting = <A, E, R>(run: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const ctx = yield* InstanceRef
        const workspace = yield* WorkspaceRef
        const ambient: AmbientRouting | undefined =
          ctx !== undefined || workspace !== undefined
            ? {
                ...(ctx?.directory !== undefined ? { directory: ctx.directory } : {}),
                ...(ctx?.project.id !== undefined ? { project: ctx.project.id } : {}),
                ...(workspace !== undefined ? { workspace } : {}),
              }
            : undefined
        return yield* Effect.provideService(run, EventV2.PublishAmbient, ambient)
      }).pipe(
        Effect.ensuring(
          Effect.withFiber((fiber) =>
            Effect.sync(() => {
              if (canFlushBridgeSync(fiber)) GlobalBus.flushDeferred()
            }),
          ),
        ),
      )

    const publish: EventV2.Interface["publish"] = (definition, data, options) =>
      Effect.gen(function* () {
        if (options?.location) return yield* withAmbientRouting(events.publish(definition, data, options))
        const ctx = yield* InstanceRef
        if (!ctx) return yield* withAmbientRouting(events.publish(definition, data, options))
        const workspaceID = yield* WorkspaceRef
        return yield* withAmbientRouting(
          events.publish(definition, data, {
            ...options,
            location: new Location.Info({
              directory: AbsolutePath.make(ctx.directory),
              ...(workspaceID ? { workspaceID } : {}),
              project: { id: Project.ID.make(ctx.project.id), directory: AbsolutePath.make(ctx.worktree) },
            }),
          }),
        )
      })

    const replay: EventV2.Interface["replay"] = (event, options) => withAmbientRouting(events.replay(event, options))

    const replayAll: EventV2.Interface["replayAll"] = (batch, options) =>
      withAmbientRouting(events.replayAll(batch, options))

    const publishSync: EventV2.Interface["publishSync"] = (definition, data, options) =>
      events.publishSync(definition, data, options)

    const service = Service.of({ ...events, publish, replay, replayAll, publishSync })
    EventV2.bindDomainAlias(service, events)
    return service
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2.node] })
