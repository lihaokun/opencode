import { EventEmitter } from "events"
import { Schema } from "effect"
import { EventV2 } from "@opencode-ai/core/event"

export type GlobalEvent = {
  directory?: string
  project?: string
  workspace?: string
  payload: any
}

export const EVENT_V2_BRIDGE = Symbol.for("opencode.eventV2Bridge")
const isEventV2Id = Schema.is(EventV2.ID)
const fallbackPayloadIds = new WeakMap<object, string>()
const fallbackEventV2Ids = new WeakMap<object, string>()
const bridgedFrames = new WeakSet<object>()
const trustedBridgedFrames = new WeakSet<GlobalEvent>()
const materializedSnapshots = new WeakSet<GlobalEvent>()
const trustedFrozenJson = new WeakSet<object>()
const frameDomains = new WeakMap<object, string | symbol>()
const FAILED_JSON_SNAPSHOT: { readonly ok: false } = Object.freeze({ ok: false })

export function tagFrameDomain<T extends GlobalEvent>(frame: T, domainToken: string | symbol): T {
  // Domain assignment is immutable once a frame has been materialized or trusted.
  if (materializedSnapshots.has(frame) || trustedBridgedFrames.has(frame)) return frame
  frameDomains.set(frame, domainToken)
  return frame
}

function isTrustedFrozenJsonValue(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (typeof value === "object") return trustedFrozenJson.has(value)
  return false
}

function freezeAndTrustJson(root: unknown): void {
  const visited = new Set<object>()
  const stack: Array<unknown> = [root]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (typeof cur !== "object" || cur === null) continue
    if (trustedFrozenJson.has(cur) || visited.has(cur)) continue
    visited.add(cur)
    if (!Object.isFrozen(cur)) Object.freeze(cur)
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) stack.push(cur[i])
      continue
    }
    const obj = cur as Record<string, unknown>
    for (const key of Object.keys(obj)) stack.push(obj[key])
  }
  for (const obj of visited) trustedFrozenJson.add(obj)
}

export function cloneFrozenJson(
  value: unknown,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol" || value === undefined) {
    return FAILED_JSON_SNAPSHOT
  }
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return FAILED_JSON_SNAPSHOT
    const parsed: unknown = JSON.parse(serialized)
    freezeAndTrustJson(parsed)
    return Object.freeze({ ok: true, value: parsed })
  } catch {
    return FAILED_JSON_SNAPSHOT
  }
}

function cloneProvenBridgedPayload(value: unknown): unknown | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  if (Object.getPrototypeOf(value) !== Object.prototype) return undefined
  const keys = Reflect.ownKeys(value)
  const ownData = (obj: object, key: string): { readonly ok: boolean; readonly value: unknown } => {
    const desc = Object.getOwnPropertyDescriptor(obj, key)
    if (desc === undefined || desc.enumerable !== true || desc.get !== undefined || desc.set !== undefined) {
      return { ok: false, value: undefined }
    }
    return { ok: true, value: desc.value }
  }
  if (keys.length === 3 && keys.includes("id") && keys.includes("type") && keys.includes("properties")) {
    const id = ownData(value, "id")
    const type = ownData(value, "type")
    const properties = ownData(value, "properties")
    if (
      id.ok &&
      type.ok &&
      properties.ok &&
      typeof id.value === "string" &&
      typeof type.value === "string" &&
      isTrustedFrozenJsonValue(properties.value)
    ) {
      return { id: id.value, type: type.value, properties: properties.value }
    }
  }
  if (keys.length === 3 && keys.includes("id") && keys.includes("type") && keys.includes("syncEvent")) {
    const id = ownData(value, "id")
    const type = ownData(value, "type")
    const syncEvent = ownData(value, "syncEvent")
    if (
      id.ok &&
      type.ok &&
      syncEvent.ok &&
      typeof id.value === "string" &&
      type.value === "sync" &&
      typeof syncEvent.value === "object" &&
      syncEvent.value !== null &&
      !Array.isArray(syncEvent.value) &&
      Object.getPrototypeOf(syncEvent.value) === Object.prototype
    ) {
      const se = syncEvent.value
      const seKeys = Reflect.ownKeys(se)
      if (
        seKeys.length === 5 &&
        seKeys.includes("id") &&
        seKeys.includes("type") &&
        seKeys.includes("seq") &&
        seKeys.includes("aggregateID") &&
        seKeys.includes("data")
      ) {
        const seId = ownData(se, "id")
        const seType = ownData(se, "type")
        const seSeq = ownData(se, "seq")
        const seAgg = ownData(se, "aggregateID")
        const seData = ownData(se, "data")
        if (
          seId.ok &&
          seType.ok &&
          seSeq.ok &&
          seAgg.ok &&
          seData.ok &&
          typeof seId.value === "string" &&
          typeof seType.value === "string" &&
          typeof seSeq.value === "number" &&
          Number.isFinite(seSeq.value) &&
          typeof seAgg.value === "string" &&
          isTrustedFrozenJsonValue(seData.value)
        ) {
          return {
            id: id.value,
            type: "sync",
            syncEvent: {
              id: seId.value,
              type: seType.value,
              seq: seSeq.value,
              aggregateID: seAgg.value,
              data: seData.value,
            },
          }
        }
      }
    }
  }
  return undefined
}

export function createBridgedFrame(input: {
  readonly directory?: string
  readonly project?: string
  readonly workspace?: string
  readonly payload: unknown
  readonly domainToken: string | symbol
}): GlobalEvent {
  // Read and validate routing fields once as strings before freezing so external objects can
  // never enter trustedFrozenJson via routing fields.
  const rawDirectory: unknown = input.directory
  const rawProject: unknown = input.project
  const rawWorkspace: unknown = input.workspace
  const directory = typeof rawDirectory === "string" ? rawDirectory : undefined
  const project = typeof rawProject === "string" ? rawProject : undefined
  const workspace = typeof rawWorkspace === "string" ? rawWorkspace : undefined
  // Fast-path EventV2Bridge envelopes wrapping internally JSON-round-tripped frozen values by
  // copying into a fresh wrapper; detach and JSON-round-trip any other payload so accessors,
  // non-enumerable toJSON hooks, shallow-frozen inputs, or mutable descendants never bypass isolation.
  let safePayload = cloneProvenBridgedPayload(input.payload)
  if (safePayload === undefined && input.payload !== undefined) {
    const serialized = JSON.stringify(input.payload)
    safePayload = serialized !== undefined ? (JSON.parse(serialized) as unknown) : null
  }
  const frame: GlobalEvent = {
    ...(directory !== undefined ? { directory } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    payload: safePayload,
  }
  Object.defineProperty(frame, EVENT_V2_BRIDGE, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  frameDomains.set(frame, input.domainToken)
  freezeAndTrustJson(frame)
  trustedBridgedFrames.add(frame)
  return frame
}

export function frameDomainOf(frame: unknown): string | symbol | undefined {
  if (typeof frame !== "object" || frame === null) return undefined
  return frameDomains.get(frame)
}

function isConcreteDirectory(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value !== "global"
}

export function isBridgedFrame(frame: unknown): boolean {
  if (typeof frame !== "object" || frame === null) return false
  if (bridgedFrames.has(frame)) return true
  try {
    const desc = Object.getOwnPropertyDescriptor(frame, EVENT_V2_BRIDGE)
    if (
      desc !== undefined &&
      desc.get === undefined &&
      desc.set === undefined &&
      desc.value === true &&
      desc.writable === false &&
      desc.configurable === false &&
      desc.enumerable === false
    ) {
      bridgedFrames.add(frame)
      return true
    }
    return false
  } catch {
    return bridgedFrames.has(frame)
  }
}

export function resolvePayloadId(payload: object, existingId: unknown, requireEventV2Id = false): string {
  const valid = (v: unknown): v is string => (requireEventV2Id ? isEventV2Id(v) : typeof v === "string" && v.length > 0)
  if (valid(existingId)) return existingId
  const cache = requireEventV2Id ? fallbackEventV2Ids : fallbackPayloadIds
  const cached = cache.get(payload)
  if (cached !== undefined) return cached
  let syncId: string | undefined
  try {
    const syncEvent = (payload as { readonly syncEvent?: unknown }).syncEvent
    if (typeof syncEvent === "object" && syncEvent !== null && syncEvent !== payload) {
      const candidate = (syncEvent as { readonly id?: unknown }).id
      if (valid(candidate)) syncId = candidate
    }
  } catch {}
  const id = syncId ?? EventV2.ID.create()
  cache.set(payload, id)
  if (!fallbackPayloadIds.has(payload)) fallbackPayloadIds.set(payload, id)
  if (isEventV2Id(id) && !fallbackEventV2Ids.has(payload)) fallbackEventV2Ids.set(payload, id)
  return id
}

export function deepFreezeJson(root: unknown): void {
  // General-purpose deep freeze with cycle detection; never adds external objects (which may
  // contain getters) into trustedFrozenJson.
  const visited = new Set<object>()
  const stack: Array<unknown> = [root]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (typeof cur !== "object" || cur === null) continue
    if (trustedFrozenJson.has(cur) || visited.has(cur)) continue
    visited.add(cur)
    if (!Object.isFrozen(cur)) Object.freeze(cur)
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) stack.push(cur[i])
      continue
    }
    const obj = cur as Record<string, unknown>
    for (const key of Object.keys(obj)) stack.push(obj[key])
  }
}

function materializeFrameWithKind(
  frame: unknown,
  fillMutableId: boolean,
): { readonly frame: GlobalEvent | undefined; readonly isDisposal: boolean; readonly isBridged: boolean } {
  if (typeof frame !== "object" || frame === null) return { frame: undefined, isDisposal: false, isBridged: false }
  if (materializedSnapshots.has(frame as GlobalEvent)) {
    const existing = frame as GlobalEvent
    const existingType = (existing.payload as { readonly type?: unknown } | undefined)?.type
    return {
      frame: existing,
      isDisposal: existingType === "server.instance.disposed" || existingType === "global.disposed",
      isBridged: false,
    }
  }
  if (isBridgedFrame(frame)) return { frame: undefined, isDisposal: false, isBridged: true }
  const domain = frameDomainOf(frame)
  const finishWire = (wire: GlobalEvent): GlobalEvent => {
    materializedSnapshots.add(wire)
    if (domain !== undefined) frameDomains.set(wire, domain)
    return wire
  }
  let isDisposal = false
  try {
    const rec = frame as Record<string, unknown>
    const payload: unknown = rec.payload
    if (typeof payload !== "object" || payload === null) return { frame: undefined, isDisposal: false, isBridged: false }
    const rawType: unknown = (payload as { readonly type?: unknown }).type
    if (typeof rawType !== "string") return { frame: undefined, isDisposal: false, isBridged: false }
    isDisposal = rawType === "server.instance.disposed" || rawType === "global.disposed"
    const directory: unknown = rec.directory
    const project: unknown = rec.project
    const workspace: unknown = rec.workspace
    if (directory !== undefined && typeof directory !== "string") return { frame: undefined, isDisposal, isBridged: false }
    if (project !== undefined && typeof project !== "string") return { frame: undefined, isDisposal, isBridged: false }
    if (workspace !== undefined && typeof workspace !== "string") return { frame: undefined, isDisposal, isBridged: false }
    const rawId: unknown = (payload as { readonly id?: unknown }).id
    if (rawId !== undefined && typeof rawId !== "string") return { frame: undefined, isDisposal, isBridged: false }

    const requireEventV2Id = rawType === "global.disposed"
    const finalId = resolvePayloadId(payload, rawId, requireEventV2Id)
    if (fillMutableId && (rawId === undefined || rawId === "")) {
      try {
        ;(payload as { id?: unknown }).id = finalId
      } catch {}
    }

    if (rawType === "server.instance.disposed") {
      const concreteEnvDir = isConcreteDirectory(directory) ? directory : undefined
      let propsDir: string | undefined
      const rawProps = (payload as { readonly properties?: unknown }).properties
      if (typeof rawProps === "object" && rawProps !== null && !Array.isArray(rawProps)) {
        const d = (rawProps as { readonly directory?: unknown }).directory
        if (isConcreteDirectory(d)) propsDir = d
      }
      const resolvedDir = propsDir ?? concreteEnvDir
      if (resolvedDir === undefined) return { frame: undefined, isDisposal: true, isBridged: false }
      const wire: GlobalEvent = Object.freeze({
        directory: concreteEnvDir ?? resolvedDir,
        ...(project !== undefined ? { project } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        payload: Object.freeze({
          id: finalId,
          type: "server.instance.disposed",
          properties: Object.freeze({ directory: resolvedDir }),
        }),
      })
      return { frame: finishWire(wire), isDisposal: true, isBridged: false }
    }

    if (rawType === "global.disposed") {
      // Read properties and nested directory inside the guarded try block so throwing getters fail closed consistently
      const rawProps = (payload as { readonly properties?: unknown }).properties
      if (typeof rawProps === "object" && rawProps !== null && !Array.isArray(rawProps)) {
        void (rawProps as { readonly directory?: unknown }).directory
      }
      const wire: GlobalEvent = Object.freeze({
        directory: typeof directory === "string" && directory.length > 0 ? directory : "global",
        ...(project !== undefined ? { project } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        payload: Object.freeze({ id: finalId, type: "global.disposed", properties: Object.freeze({}) }),
      })
      return { frame: finishWire(wire), isDisposal: true, isBridged: false }
    }

    const cloned = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    if (typeof cloned !== "object" || cloned === null || Array.isArray(cloned)) {
      return { frame: undefined, isDisposal: false, isBridged: false }
    }
    cloned.id = finalId
    cloned.type = rawType
    freezeAndTrustJson(cloned)
    const wire: GlobalEvent = Object.freeze({
      ...(directory !== undefined ? { directory } : {}),
      ...(project !== undefined ? { project } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      payload: cloned,
    })
    return { frame: finishWire(wire), isDisposal: false, isBridged: false }
  } catch {
    return { frame: undefined, isDisposal, isBridged: false }
  }
}

export function snapshotNativeFrame(frame: unknown): GlobalEvent | undefined {
  return materializeFrameWithKind(frame, false).frame
}

function sanitizeDeferredFrame(frame: unknown): GlobalEvent | undefined {
  if (typeof frame !== "object" || frame === null) return undefined
  if (materializedSnapshots.has(frame as GlobalEvent) || trustedBridgedFrames.has(frame as GlobalEvent)) {
    return frame as GlobalEvent
  }
  if (isBridgedFrame(frame)) {
    try {
      const rec = frame as Record<string, unknown>
      const directory = rec.directory
      const project = rec.project
      const workspace = rec.workspace
      if (directory !== undefined && typeof directory !== "string") return undefined
      if (project !== undefined && typeof project !== "string") return undefined
      if (workspace !== undefined && typeof workspace !== "string") return undefined
      const serialized = JSON.stringify(rec.payload)
      if (serialized === undefined) return undefined
      const payload: unknown = JSON.parse(serialized)
      const domain = frameDomainOf(frame)
      const clone: GlobalEvent = {
        ...(directory !== undefined ? { directory } : {}),
        ...(project !== undefined ? { project } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        payload,
      }
      Object.defineProperty(clone, EVENT_V2_BRIDGE, {
        value: true,
        enumerable: false,
        writable: false,
        configurable: false,
      })
      if (domain !== undefined) frameDomains.set(clone, domain)
      freezeAndTrustJson(clone)
      trustedBridgedFrames.add(clone)
      return clone
    } catch {
      return undefined
    }
  }
  return materializeFrameWithKind(frame, false).frame
}

type SystemListenerPhase = "bridge" | "priority" | "default"

const SYSTEM_LISTENER_PHASES: ReadonlyArray<SystemListenerPhase> = ["bridge", "priority", "default"]

type SystemListenerEntry = {
  readonly fn: (event: GlobalEvent) => void
  readonly onAdmit?: (event: GlobalEvent) => boolean
  readonly onReserve?: (frameDomain?: string | symbol) => (event: GlobalEvent | undefined) => boolean
  readonly phase: SystemListenerPhase
}

type SystemReservation = {
  readonly entry: SystemListenerEntry
  readonly complete: (event: GlobalEvent | undefined) => boolean
}

type PendingSystemItem = {
  event: GlobalEvent | undefined
  readonly listeners: ReadonlyArray<SystemListenerEntry>
  readonly reservations: Array<SystemReservation>
  admitted?: Set<SystemListenerEntry>
}

type PendingOrdinaryItem =
  | { readonly _tag: "ready"; readonly args: [eventName: "event", event: GlobalEvent] }
  | { readonly _tag: "slot"; ready: boolean; frames: ReadonlyArray<GlobalEvent> }

class GlobalBusEmitter extends EventEmitter<{
  event: [GlobalEvent]
}> {
  private readonly systemListeners = new Set<SystemListenerEntry>()
  private readonly pendingSystem: Array<PendingSystemItem> = []
  private readonly pendingOrdinary: Array<PendingOrdinaryItem> = []
  private materializing = 0
  private drainingSystem = false
  private drainingOrdinary = false
  private ordinaryFlushScheduled = false
  private offIdle: (() => void) | undefined

  onBridgeSystemEvent(
    fn: (event: GlobalEvent) => void,
    onAdmit?: (event: GlobalEvent) => boolean,
    onReserve?: (frameDomain?: string | symbol) => (event: GlobalEvent | undefined) => boolean,
  ): () => void {
    const entry: SystemListenerEntry = { fn, onAdmit, onReserve, phase: "bridge" }
    this.systemListeners.add(entry)
    return () => {
      this.systemListeners.delete(entry)
    }
  }

  onSystemEvent(
    fn: (event: GlobalEvent) => void,
    onAdmit?: (event: GlobalEvent) => boolean,
    onReserve?: (frameDomain?: string | symbol) => (event: GlobalEvent | undefined) => boolean,
    opts?: { readonly priority?: boolean },
  ): () => void {
    const entry: SystemListenerEntry = {
      fn,
      onAdmit,
      onReserve,
      phase: opts?.priority === true ? "priority" : "default",
    }
    this.systemListeners.add(entry)
    return () => {
      this.systemListeners.delete(entry)
    }
  }

  private isStackDeferred(): boolean {
    return this.materializing > 0 || this.drainingSystem || EventV2.isSyncDrainActive() || EventV2.isCommitTxActive()
  }

  private scheduleOrdinaryFlush(): void {
    if (this.ordinaryFlushScheduled || this.pendingOrdinary.length === 0) return
    this.ordinaryFlushScheduled = true
    queueMicrotask(() => {
      this.ordinaryFlushScheduled = false
      this.flushOrdinary()
    })
  }

  private sanitizeForQueue(event: GlobalEvent): GlobalEvent | undefined {
    if (materializedSnapshots.has(event) || trustedBridgedFrames.has(event)) return event
    this.materializing += 1
    try {
      return sanitizeDeferredFrame(event)
    } finally {
      this.materializing -= 1
      if (this.materializing === 0) this.drainSystem()
    }
  }

  enqueueDeferred(event: GlobalEvent): void {
    if (materializedSnapshots.has(event) || trustedBridgedFrames.has(event)) {
      this.pendingOrdinary.push({ _tag: "ready", args: ["event", event] })
      this.syncIdleRegistration()
      if (!this.isStackDeferred()) this.scheduleOrdinaryFlush()
      return
    }
    // Reserve FIFO position BEFORE evaluating untrusted getters so reentrant emits queue behind
    // this frame and pending system tickets drain cleanly once outermost sanitization completes.
    const slot = this.reserveOrdinarySlot()
    let safe: GlobalEvent | undefined
    try {
      safe = this.sanitizeForQueue(event)
    } finally {
      slot.fill(safe !== undefined ? [safe] : [])
    }
  }

  reserveOrdinarySlot(): { readonly fill: (frames: ReadonlyArray<GlobalEvent>) => void } {
    const item: Extract<PendingOrdinaryItem, { readonly _tag: "slot" }> = {
      _tag: "slot",
      ready: false,
      frames: [],
    }
    this.pendingOrdinary.push(item)
    this.syncIdleRegistration()
    let filled = false
    return {
      fill: (frames: ReadonlyArray<GlobalEvent>) => {
        if (filled) return
        filled = true
        const safeFrames: Array<GlobalEvent> = []
        let completed = false
        try {
          for (const frame of frames) {
            const safe = this.sanitizeForQueue(frame)
            if (safe !== undefined) safeFrames.push(safe)
          }
          completed = true
        } finally {
          item.frames = completed ? safeFrames : []
          item.ready = true
          if (this.materializing === 0) this.drainSystem()
          this.syncIdleRegistration()
          if (!this.isStackDeferred()) this.scheduleOrdinaryFlush()
        }
      },
    }
  }

  flushDeferred(): boolean {
    return this.flushOrdinary()
  }

  private syncIdleRegistration(): void {
    if (this.pendingOrdinary.length > 0) {
      if (this.offIdle === undefined) {
        this.offIdle = EventV2.onDispatchIdle(() => {
          this.scheduleOrdinaryFlush()
        })
      }
      return
    }
    if (this.offIdle !== undefined) {
      const off = this.offIdle
      this.offIdle = undefined
      off()
    }
  }

  private admitItem(item: PendingSystemItem): boolean {
    if (item.event === undefined) return false
    let admittedAny = false
    for (const entry of item.listeners) {
      if (!this.systemListeners.has(entry) || entry.onAdmit === undefined) continue
      if (item.admitted?.has(entry)) continue
      if (item.admitted === undefined) item.admitted = new Set()
      item.admitted.add(entry)
      let ok = false
      try {
        ok = entry.onAdmit(item.event)
      } catch {}
      if (ok) {
        admittedAny = true
        continue
      }
      item.admitted.delete(entry)
    }
    return admittedAny
  }

  private drainSystem(): boolean {
    if (this.materializing > 0 || this.drainingSystem || this.pendingSystem.length === 0) return false
    let hadDelivered = false
    this.drainingSystem = true
    try {
      for (let i = 0; i < this.pendingSystem.length; i++) {
        const item = this.pendingSystem[i]
        if (item === undefined) continue
        if (item.reservations.length > 0) {
          for (const r of item.reservations) {
            const live = this.systemListeners.has(r.entry)
            let admitted = false
            try {
              admitted = r.complete(live ? item.event : undefined)
            } catch {}
            if (live && admitted && item.event !== undefined) {
              if (item.admitted === undefined) item.admitted = new Set()
              item.admitted.add(r.entry)
              hadDelivered = true
            }
          }
          item.reservations.length = 0
        }
        if (item.event === undefined) continue
        if (this.admitItem(item)) hadDelivered = true
        for (const entry of item.listeners) {
          if (!this.systemListeners.has(entry)) continue
          if (item.admitted?.has(entry)) continue
          if (item.admitted === undefined) item.admitted = new Set()
          item.admitted.add(entry)
          hadDelivered = true
          try {
            entry.fn(item.event)
          } catch {}
        }
      }
      this.pendingSystem.length = 0
    } finally {
      this.drainingSystem = false
    }
    return hadDelivered
  }

  private emitOrdinaryIsolated(frame: GlobalEvent): { readonly hadListeners: boolean; readonly didThrow: boolean; readonly thrown: unknown } {
    const snapshot = this.rawListeners("event")
    if (snapshot.length === 0) return { hadListeners: false, didThrow: false, thrown: undefined }
    let didThrow = false
    let thrown: unknown
    for (const raw of snapshot) {
      try {
        ;(raw as (event: GlobalEvent) => void).call(this, frame)
      } catch (err) {
        if (!didThrow) {
          didThrow = true
          thrown = err
        }
      }
    }
    return { hadListeners: true, didThrow, thrown }
  }

  private flushOrdinary(): boolean {
    if (this.drainingOrdinary || this.isStackDeferred() || this.pendingOrdinary.length === 0) {
      this.syncIdleRegistration()
      return false
    }
    let hadOrdinary = false
    this.drainingOrdinary = true
    try {
      while (this.pendingOrdinary.length > 0 && !this.isStackDeferred()) {
        const head = this.pendingOrdinary[0]!
        if (head._tag === "slot" && !head.ready) break
        this.pendingOrdinary.shift()
        this.syncIdleRegistration()
        if (head._tag === "ready") {
          if (this.emitOrdinaryIsolated(head.args[1]).hadListeners) hadOrdinary = true
          continue
        }
        for (const frame of head.frames) {
          if (this.emitOrdinaryIsolated(frame).hadListeners) hadOrdinary = true
        }
      }
    } finally {
      this.drainingOrdinary = false
      this.syncIdleRegistration()
    }
    return hadOrdinary
  }

  override emit(...args: [eventName: "event", event: GlobalEvent]): boolean {
    const name: string = args[0]
    if (name !== "event") return super.emit(...args)
    const event = args[1]
    const frameDomain = frameDomainOf(event)
    // Reserve ordinary delivery position strictly at admission time so native and bridged EventV2
    // frames flush in exact admission FIFO order independently of which domain drains first.
    const deferOrdinary = this.drainingOrdinary || this.isStackDeferred() || this.pendingOrdinary.length > 0
    const ordinarySlot = deferOrdinary ? this.reserveOrdinarySlot() : undefined
    const hasSystem = this.systemListeners.size > 0 || this.drainingSystem
    let ordinaryEvent: GlobalEvent | undefined = event
    let emitFailed = false
    try {
      if (hasSystem) {
        const current = [...this.systemListeners]
        const listeners = SYSTEM_LISTENER_PHASES.flatMap((phase) => current.filter((entry) => entry.phase === phase))
        const item: PendingSystemItem = { event: undefined, listeners, reservations: [] }
        this.pendingSystem.push(item)
        this.materializing += 1
        try {
          // Acquire dedicated internal bridge reservations ahead of all externally selectable
          // priority and default onReserve callbacks while pendingSystem and materializing are active;
          // complete them strictly at the FIFO head inside drainSystem().
          for (const entry of listeners) {
            if (!this.systemListeners.has(entry) || entry.onReserve === undefined) continue
            try {
              item.reservations.push({ entry, complete: entry.onReserve(frameDomain) })
            } catch {}
          }
          const materialized = materializeFrameWithKind(event, true)
          item.event = materialized.frame
          ordinaryEvent = materialized.isBridged ? sanitizeDeferredFrame(event) : materialized.frame
        } catch (err) {
          emitFailed = true
          throw err
        } finally {
          this.materializing -= 1
        }
      }
      if (!hasSystem) {
        this.materializing += 1
        try {
          const materialized = materializeFrameWithKind(event, true)
          ordinaryEvent = materialized.isBridged ? sanitizeDeferredFrame(event) : materialized.frame
        } catch {
          emitFailed = true
        } finally {
          this.materializing -= 1
        }
      }
    } finally {
      if (ordinarySlot !== undefined) {
        ordinarySlot.fill(emitFailed || ordinaryEvent === undefined ? [] : [ordinaryEvent])
      }
      if (emitFailed && this.materializing === 0) {
        this.drainSystem()
      }
    }
    if (deferOrdinary) {
      const hadSystem = this.drainSystem()
      const flushed = !this.drainingOrdinary && !this.isStackDeferred() ? this.flushOrdinary() : false
      return hadSystem || flushed || this.listenerCount("event") > 0
    }
    const hadSystem = this.drainSystem()
    if (ordinaryEvent === undefined) {
      const deferredOrdinary = this.pendingOrdinary.length > 0 && !this.isStackDeferred() ? this.flushOrdinary() : false
      return hadSystem || deferredOrdinary
    }
    if (this.isStackDeferred()) {
      this.pendingOrdinary.unshift({ _tag: "ready", args: [args[0], ordinaryEvent] })
      this.syncIdleRegistration()
      return hadSystem || this.listenerCount("event") > 0
    }
    let result = { hadListeners: false, didThrow: false, thrown: undefined as unknown }
    this.drainingOrdinary = true
    try {
      result = this.emitOrdinaryIsolated(ordinaryEvent)
    } finally {
      this.drainingOrdinary = false
      this.syncIdleRegistration()
    }
    const deferredOrdinary = this.pendingOrdinary.length > 0 && !this.isStackDeferred() ? this.flushOrdinary() : false
    if (result.didThrow) throw result.thrown
    return hadSystem || result.hadListeners || deferredOrdinary
  }
}

export const GlobalBus = new GlobalBusEmitter()
