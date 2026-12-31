// non-interactive CLI run loop with server-side SessionTreeActivity quiescence
import { EOL } from "os"
import { Effect, Option, Schema } from "effect"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { SessionTreeActivityEvent } from "@opencode-ai/schema/session-tree-activity-event"
import type { GlobalEvent, OpencodeClient, PermissionRequest, QuestionRequest, ToolPart } from "@opencode-ai/sdk/v2"
import type { Agent } from "@/agent/agent"
import { InstanceRef } from "@/effect/instance-ref"
import { RUNNER_INFRASTRUCTURE_ERROR_REF } from "@/effect/runner"
import type { InstanceContext } from "@/project/instance-context"
import { EXPECTED_SCOPE_HEADER, SCOPE_HEADER } from "@/server/shared/scope-header"
import { MessageID } from "@/session/schema"
import { FormatErrorMessage, FormatUnknownError } from "../../error"
import { UI } from "../../ui"
import type { toolInlineInfo } from "./tool"

const decodeTreeActivity = Schema.decodeUnknownOption(SessionTreeActivityEvent.Activity.data)

export const DEFAULT_CEILING_MS = 600_000
export const MAX_TIMER_DELAY_MS = 2_147_483_647
const PREFLIGHT_TIMEOUT_MS = 30_000
const ADMISSION_TIMEOUT_MS = 30_000
const STREAM_LIVENESS_TIMEOUT_MS = 60_000
const REPLY_TIMEOUT_MS = 15_000
const ABORT_POST_TIMEOUT_MS = 4_500
const ABORT_GRACE_MS = 5_000
const HTTP_GRACE_MS = 150
const HTTP_SETTLE_WAIT_MS = 5_000
const BUSY_IDLE_MISMATCH_MS = 5_000
const CLEANUP_GRACE_MS = 2_000
const MAX_BUFFER_SIZE = 10_000
const MAX_HOPS = 1_024
const MAX_PREFLIGHT_ROUNDS = 8
const MAX_REPLY_BARRIER_ROUNDS = 32
const MAX_PENDING_MOVE_EVENTS = 256
const VALID_AGENT_MODES = new Set(["subagent", "primary", "all"])
const VALID_SHARE_MODES = new Set(["manual", "auto", "disabled"])

export type RouteKey = { readonly directory?: string; readonly workspace?: string }
export type NonInteractiveFilePart = {
  readonly type: "file"
  readonly url: string
  readonly filename: string
  readonly mime: string
}
export type NonInteractivePromptPart =
  | NonInteractiveFilePart
  | { readonly type: "text"; readonly text: string }
export type NonInteractiveModelInput = {
  readonly providerID: string
  readonly modelID: string
}
export type NonInteractiveLocalAgent = {
  readonly agentSvc: Agent.Interface
  readonly localInstance: InstanceContext
}
export type SelectNonInteractiveSessionInput = {
  readonly sdk: OpencodeClient
  readonly args: { readonly session?: string; readonly continue?: boolean; readonly fork?: boolean }
  readonly attach: boolean
  readonly directory?: string
  readonly root: string
  readonly title?: string
  readonly rules: PermissionV1.Ruleset
  readonly httpFetch: typeof globalThis.fetch
  readonly initTimeoutMs?: number
}
export type NonInteractiveInput = {
  readonly client: OpencodeClient
  readonly sessionID: string
  readonly format: "default" | "json"
  readonly attach: boolean
  readonly agent?: string
  readonly localAgent?: NonInteractiveLocalAgent
  readonly autoShare: boolean
  readonly share: boolean
  readonly auto: boolean
  readonly thinking: boolean
  readonly command?: string
  readonly arguments?: string
  readonly commandModel?: string
  readonly model?: NonInteractiveModelInput
  readonly variant?: string
  readonly fileParts?: readonly NonInteractiveFilePart[]
  readonly parts: readonly NonInteractivePromptPart[]
  readonly initialRoute: RouteKey
  readonly initialSawScopeHeader: boolean
  readonly initialSawNonFixedScopeHeader?: boolean
  readonly initialServerFixedWorkspace?: string
  readonly initialScopeHeader?: string
  readonly httpFetch: typeof globalThis.fetch
  readonly sseFetch: typeof globalThis.fetch
  readonly moveConfirmTimeoutMs?: number
  readonly admissionTimeoutMs?: number
  readonly httpSettleWaitMs?: number
  readonly busyIdleMismatchMs?: number
  readonly replyTimeoutMs?: number
}
export type InFlightReply = {
  readonly id: string
  readonly sessionID: string
  routeKey?: string
  transportWorkspace?: string
  readonly explicitWorkspace?: string
  conflictingFixedWorkspace?: string
  scope: string
  provisional: boolean
  scopeConfirmed: boolean
}
export type ParsedScopeHeader =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly scope: string; readonly fixedWorkspace?: string }
  | { readonly kind: "malformed" }
export type RootResolution = {
  readonly watchRootID: string
  readonly ancestorChain: readonly string[]
  readonly isCyclicAncestry: boolean
  readonly ancestorParents: ReadonlyMap<string, string | undefined>
  readonly ancestorRoutes: ReadonlyMap<string, RouteKey>
  readonly extraPreflightRoutes: readonly RouteKey[]
  readonly observedHeaderScopes: readonly string[]
  readonly sawScopeHeader: boolean
  readonly sawNonFixedScopeHeader?: boolean
  readonly serverFixedWorkspace?: string
}
export type AbortReason = "ceiling" | "reply_failed"
export type RunLoopDecision = "continue" | "finish_clean" | "finish_error" | "finish_abandoned"
export type ReplyOutcome =
  | { readonly _tag: "aborted" }
  | { readonly _tag: "deduped" }
  | { readonly _tag: "timeout" }
  | {
      readonly _tag: "resolved"
      readonly res: { readonly data?: unknown; readonly error?: unknown; readonly response?: Response }
      readonly intendedScope: string
    }
  | { readonly _tag: "rejected"; readonly err: unknown }
export type RunLoopInput = {
  readonly phase: "buffering" | "online"
  readonly streamClosed: boolean
  readonly disposed: boolean
  readonly preflightFailed: boolean
  readonly bufferOverflow: boolean
  readonly admissionTimedOut: boolean
  readonly httpSettleTimedOut: boolean
  readonly busyIdleMismatchTimedOut: boolean
  readonly aborting: boolean
  readonly abortReason: AbortReason | undefined
  readonly abortPostConfirmed: boolean
  readonly abortGraceExpired: boolean
  readonly httpFailed: boolean
  readonly httpSettled: boolean
  readonly httpGraceExpired: boolean
  readonly requestAdmittedOnStream: boolean
  readonly selectedIdle: boolean
  readonly selectedBusy: boolean
  readonly treeActive: number | undefined
  readonly pendingReplies: number
  readonly hasError: boolean
}
export type BufferedGlobalEvent = {
  readonly envelope: GlobalEvent
  readonly eventSeq: number
  readonly arrivedAtMs: number
  readonly queuedBeforeFixedDiscovery?: boolean
}
export type PrefetchedMoveOutcome =
  | {
      readonly _tag: "ok"
      readonly batchStartedSeq: number
      readonly parsedScope: ReturnType<typeof parseScopeHeader>
      readonly sess: { readonly id: string; readonly directory?: string; readonly workspaceID?: string }
    }
  | {
      readonly _tag: "error"
      readonly err: unknown
    }
export type PrefetchedMoveHandle = {
  readonly sid: string
  readonly movedWs: string
  readonly movedDir?: string
  readonly envDir?: string
  readonly batchStartedSeq: number
  readonly promise: Promise<PrefetchedMoveOutcome>
  readonly abort: AbortController
  outcome?: PrefetchedMoveOutcome
}
export type ActiveMoveConfirmation = {
  readonly sessionID: string
  readonly targetWs: string
  readonly promise: Promise<void>
  readonly abort: AbortController
}
export type MoveConfirmTarget = {
  readonly sid: string
  readonly movedWs: string
  readonly movedDir: string | undefined
  readonly moveEnvelope: GlobalEvent
}
export type QueuedMoveEvent =
  | {
      readonly _tag: "event"
      readonly envelope: GlobalEvent
      readonly fromDrain: boolean
      readonly queuedAtMs: number
      readonly eventSeq: number
      readonly queuedBeforeFixedDiscovery?: boolean
      moveTarget?: MoveConfirmTarget
      prefetchedMove?: PrefetchedMoveHandle
    }
  | {
      readonly _tag: "http_settled"
      readonly queuedAtMs: number
    }

export type NonInteractiveState = {
  readonly selectedSessionID: string
  readonly requestMessageID: string
  readonly ceilingMs: number
  phase: "buffering" | "online"
  streamClosed: boolean
  disposed: boolean
  preflightFailed: boolean
  bufferOverflow: boolean
  admissionTimedOut: boolean
  httpSettleTimedOut: boolean
  busyIdleMismatchTimedOut: boolean
  aborting: boolean
  abortReason: AbortReason | undefined
  abortPostConfirmed: boolean
  abortGraceExpired: boolean
  httpSubmitFailed: boolean
  httpFailed: boolean
  httpSettled: boolean
  httpGraceExpired: boolean
  requestAdmittedOnStream: boolean
  selectedIdle: boolean
  selectedBusy: boolean
  treeActive: number | undefined
  watchRootID: string
  ancestorChain: readonly string[]
  isCyclicAncestry: boolean
  readonly watchedSessions: Set<string>
  readonly authorizedSessions: Set<string>
  readonly sessionRoutes: Map<string, RouteKey>
  readonly trustedWorkspacesBySession: Map<string, Set<string>>
  readonly observedExecDirsBySession: Map<string, Map<string, RouteKey>>
  activeMoveConfirm: ActiveMoveConfirmation | undefined
  readonly moveConfirmQueue: QueuedMoveEvent[]
  readonly pendingMoveTimers: Set<ReturnType<typeof setTimeout>>
  readonly inFlightMovePrefetches: Set<PrefetchedMoveHandle>
  replayingMoveConfirmations: number
  readonly preflightRoutes: Map<string, RouteKey>
  preflightRouteVersion: number
  preflightPending: boolean
  readonly resolvedRouteScopes: Map<string, string>
  readonly confirmedWorkspaces: Set<string>
  readonly preFixedExplicitWorkspaces: Set<string>
  readonly deferredPreflightRequests?: ReadonlyArray<{
    readonly kind: "permission" | "question"
    readonly id: string
    readonly sessionID: string
    readonly workspace: string | undefined
  }>
  readonly aliasRouteKeys: Set<string>
  readonly observedPreflightScopes: Set<string>
  readonly reconciledBothScopes: Set<string>
  sawAnyScopeHeader: boolean
  sawNonFixedScopeHeader: boolean
  serverFixedWorkspace: string | undefined
  readonly inFlightPermissions: Set<InFlightReply>
  readonly handledPermissions: Map<string, Set<string>>
  readonly unconfirmedHandledPermissions: Map<
    string,
    { readonly id: string; readonly sessionID: string; readonly explicitWorkspace?: string }
  >
  readonly unconfirmedNotFoundPermissions: Map<
    string,
    { readonly id: string; readonly sessionID: string; readonly explicitWorkspace?: string }
  >
  readonly notFoundPermissionRoutes: Set<string>
  readonly inFlightQuestions: Set<InFlightReply>
  readonly handledQuestions: Map<string, Set<string>>
  readonly unconfirmedHandledQuestions: Map<
    string,
    { readonly id: string; readonly sessionID: string; readonly explicitWorkspace?: string }
  >
  readonly unconfirmedNotFoundQuestions: Map<
    string,
    { readonly id: string; readonly sessionID: string; readonly explicitWorkspace?: string }
  >
  readonly notFoundQuestionRoutes: Set<string>
  nextReplySeq: number
  nextEventSeq: number
  readonly pendingReplyKeys: Set<string>
  readonly pendingReplyTasks: Set<Promise<void>>
  submitTask?: Promise<void>
  abortTask?: Promise<void>
  readonly toggles: Map<string, boolean>
  readonly buffer: BufferedGlobalEvent[]
  error: string | undefined
  errorRendered: boolean
  terminated: boolean
  decision: RunLoopDecision | undefined
  preflightTimer?: ReturnType<typeof setTimeout>
  admissionWaitTimer?: ReturnType<typeof setTimeout>
  ceilingTimer?: ReturnType<typeof setTimeout>
  ceilingDeadlineMs?: number
  abortGraceTimer?: ReturnType<typeof setTimeout>
  httpGraceTimer?: ReturnType<typeof setTimeout>
  httpSettleWaitTimer?: ReturnType<typeof setTimeout>
  httpSettleDeadlineMs?: number
  busyIdleMismatchTimer?: ReturnType<typeof setTimeout>
  busyIdleMismatchDeadlineMs?: number
  streamLivenessTimer?: ReturnType<typeof setTimeout>
}
export type IncomingGlobalFrame = {
  readonly directory?: string
  readonly workspace?: string
  readonly payload?: {
    readonly id?: string
    readonly type?: string
    readonly properties?: unknown
  }
}

type Inline = {
  readonly icon: string
  readonly title: string
  readonly description?: string
}

type EmitFn = (type: string, data: Record<string, unknown>) => boolean

function inline(info: Inline): void {
  const suffix = info.description ? UI.Style.TEXT_DIM + ` ${info.description}` + UI.Style.TEXT_NORMAL : ""
  UI.println(UI.Style.TEXT_NORMAL + info.icon, UI.Style.TEXT_NORMAL + info.title + suffix)
}

function block(info: Inline, output?: string): void {
  UI.empty()
  inline(info)
  if (!output?.trim()) return
  UI.println(output)
  UI.empty()
}

function abortReasonOf(signal: AbortSignal, fallback: DOMException): unknown {
  return signal.reason !== undefined ? signal.reason : fallback
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof ReadableStream)
}

export function snapshotRunLoopInput(s: NonInteractiveState): RunLoopInput {
  return {
    phase: s.phase,
    streamClosed: s.streamClosed,
    disposed: s.disposed,
    preflightFailed: s.preflightFailed,
    bufferOverflow: s.bufferOverflow,
    admissionTimedOut: s.admissionTimedOut,
    httpSettleTimedOut: s.httpSettleTimedOut,
    busyIdleMismatchTimedOut: s.busyIdleMismatchTimedOut,
    aborting: s.aborting,
    abortReason: s.abortReason,
    abortPostConfirmed: s.abortPostConfirmed,
    abortGraceExpired: s.abortGraceExpired,
    httpFailed: s.httpFailed,
    httpSettled: s.httpSettled,
    httpGraceExpired: s.httpGraceExpired,
    requestAdmittedOnStream: s.requestAdmittedOnStream,
    selectedIdle: s.selectedIdle,
    selectedBusy: s.selectedBusy,
    treeActive: s.treeActive,
    pendingReplies: s.pendingReplyKeys.size + (s.activeMoveConfirm !== undefined ? 1 : 0) + s.replayingMoveConfirmations,
    hasError: s.error !== undefined,
  }
}

export function parseCeilingMs(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_CEILING_MS
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_CEILING_MS
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed)) return DEFAULT_CEILING_MS
  return parsed === 0 ? 0 : parsed
}

export function armCeilingTimer(
  state: NonInteractiveState,
  shouldArm: () => boolean,
  onExpire: () => void,
  maxSegmentMs: number = MAX_TIMER_DELAY_MS,
  nowMs: () => number = () => performance.now(),
  overrideTotalMs?: number,
): void {
  if (state.ceilingTimer !== undefined) {
    clearTimeout(state.ceilingTimer)
    state.ceilingTimer = undefined
  }
  const rawTotal = overrideTotalMs !== undefined ? overrideTotalMs : state.ceilingMs
  if (!Number.isFinite(rawTotal) || rawTotal <= 0) return
  const totalMs = Math.ceil(Math.min(rawTotal, Number.MAX_SAFE_INTEGER))
  const segmentCap =
    Number.isFinite(maxSegmentMs) && maxSegmentMs >= 1
      ? Math.min(MAX_TIMER_DELAY_MS, Math.floor(maxSegmentMs))
      : MAX_TIMER_DELAY_MS
  const startMs = nowMs()
  const schedule = () => {
    const elapsed = Math.max(0, nowMs() - startMs)
    const remaining = Math.ceil(totalMs - elapsed)
    if (remaining <= 0) {
      onExpire()
      return
    }
    const delay = Math.min(remaining, segmentCap)
    const handle = setTimeout(() => {
      if (state.terminated) return
      if (state.ceilingTimer !== handle) return
      state.ceilingTimer = undefined
      if (state.aborting || !shouldArm()) return
      schedule()
    }, delay)
    state.ceilingTimer = handle
  }
  schedule()
}

export function isCeilingEligible(s: NonInteractiveState): boolean {
  return (
    s.phase === "online" &&
    !s.terminated &&
    !s.aborting &&
    !s.httpFailed &&
    !s.httpSubmitFailed &&
    s.requestAdmittedOnStream &&
    !s.selectedBusy &&
    (s.selectedIdle || s.httpSettled) &&
    s.treeActive !== undefined &&
    s.treeActive > 0 &&
    s.pendingReplyKeys.size === 0 &&
    s.ceilingMs > 0
  )
}

export function shouldArmCeiling(s: NonInteractiveState): boolean {
  return isCeilingEligible(s) && s.activeMoveConfirm === undefined && s.replayingMoveConfirmations === 0
}

export function isBusyIdleMismatchEligible(s: NonInteractiveState): boolean {
  return (
    s.phase === "online" &&
    !s.terminated &&
    !s.aborting &&
    s.requestAdmittedOnStream &&
    s.httpSettled &&
    s.selectedBusy &&
    s.treeActive === 0 &&
    s.pendingReplyKeys.size === 0 &&
    !s.httpFailed &&
    !s.httpSubmitFailed &&
    !s.busyIdleMismatchTimedOut
  )
}

export function shouldArmBusyIdleMismatch(s: NonInteractiveState): boolean {
  return isBusyIdleMismatchEligible(s) && s.activeMoveConfirm === undefined && s.replayingMoveConfirmations === 0
}

export function isInfrastructureRunError(err: unknown): boolean {
  try {
    if (typeof err !== "object" || err === null) return false
    const rec = err as { readonly name?: unknown; readonly data?: unknown }
    if (rec.name !== "UnknownError") return false
    if (typeof rec.data !== "object" || rec.data === null) return false
    return (rec.data as { readonly ref?: unknown }).ref === RUNNER_INFRASTRUCTURE_ERROR_REF
  } catch {
    return false
  }
}

export function routeCacheKey(route: RouteKey): string {
  return JSON.stringify([route.directory ?? null, route.workspace ?? null])
}

export function recordPreflightRoute(s: NonInteractiveState, route: RouteKey): void {
  const key = routeCacheKey(route)
  if (s.preflightRoutes.has(key)) return
  s.preflightRoutes.set(key, route)
  s.preflightRouteVersion += 1
}

export function isExpectedNotFound(response?: Response): boolean {
  return response !== undefined && response.status === 404
}

export function replyScopeKey(route?: RouteKey): string {
  if (route?.workspace !== undefined) return JSON.stringify(["ws", route.workspace])
  return JSON.stringify(["dir", route?.directory ?? null])
}

export function replyHandledKey(id: string, scope: string): string {
  return JSON.stringify([id, scope])
}

export function replyNotFoundKey(id: string, sessionID: string, scope: string): string {
  return JSON.stringify([id, sessionID, scope])
}

export function markScopeHeaderSeen(state: NonInteractiveState): void {
  if (state.sawAnyScopeHeader) return
  state.sawAnyScopeHeader = true
  if (state.preflightPending) state.preflightRouteVersion += 1
}

export function disposeOwnedBody(body: ReadableStream<Uint8Array> | null): void {
  if (!body || body.locked) return
  try {
    const reader = body.getReader()
    void reader.cancel().catch(() => {})
    try {
      reader.releaseLock()
    } catch {}
  } catch {}
}

export function wrapCooperativeResponse(
  response: Response,
  signal: AbortSignal | undefined,
  yieldAfterReads = 32,
  yieldAfterMs = 8,
  nowMs: () => number = () => performance.now(),
): Response {
  const isEmptyStatus =
    response.status < 200 ||
    response.status > 599 ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304
  if (isEmptyStatus) {
    disposeOwnedBody(response.body)
    const headers = new Headers(response.headers)
    headers.delete("content-encoding")
    try {
      return new Response(null, { status: response.status, statusText: response.statusText, headers })
    } catch {
      return response
    }
  }
  if (!response.body || response.body.locked) return response
  let upstream: ReadableStreamDefaultReader<Uint8Array>
  try {
    upstream = response.body.getReader()
  } catch {
    return response
  }

  let upstreamReleased = false
  let proxyCtrl: ReadableStreamDefaultController<Uint8Array> | undefined
  let onAbort: (() => void) | undefined

  const releaseUpstream = () => {
    if (upstreamReleased) return
    upstreamReleased = true
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort)
      onAbort = undefined
    }
    void upstream.cancel().catch(() => {})
    try {
      upstream.releaseLock()
    } catch {}
  }

  const abortStream = () => {
    const err =
      signal !== undefined && signal.reason !== undefined ? signal.reason : new DOMException("Aborted", "AbortError")
    try {
      proxyCtrl?.error(err)
    } catch {}
    releaseUpstream()
  }

  const closeStream = () => {
    releaseUpstream()
    try {
      proxyCtrl?.close()
    } catch {}
  }

  const yieldMacrotask = () =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve()
        return
      }
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, 0)
      signal?.addEventListener("abort", done, { once: true })
    })

  let readsSinceYield = 0
  let burstStartMs = nowMs()

  const proxyBody = new ReadableStream<Uint8Array>(
    {
      start(ctrl) {
        proxyCtrl = ctrl
        if (signal) {
          if (signal.aborted) {
            abortStream()
            return
          }
          onAbort = () => abortStream()
          signal.addEventListener("abort", onAbort, { once: true })
        }
      },
      async pull(ctrl) {
        while (!upstreamReleased) {
          if (signal?.aborted) {
            abortStream()
            return
          }
          if (
            readsSinceYield >= yieldAfterReads ||
            (readsSinceYield > 0 && Math.max(0, nowMs() - burstStartMs) >= yieldAfterMs)
          ) {
            await yieldMacrotask()
            readsSinceYield = 0
            burstStartMs = nowMs()
            if (upstreamReleased) return
            if (signal?.aborted) {
              abortStream()
              return
            }
          }
          readsSinceYield += 1
          try {
            const chunk = await upstream.read()
            if (upstreamReleased) return
            if (signal?.aborted) {
              abortStream()
              return
            }
            if (chunk.done) {
              closeStream()
              return
            }
            if (chunk.value.byteLength > 0) {
              ctrl.enqueue(chunk.value)
              return
            }
          } catch (err) {
            if (!upstreamReleased) {
              try {
                ctrl.error(err)
              } catch {}
              releaseUpstream()
            }
            return
          }
        }
      },
      cancel() {
        closeStream()
      },
    },
    { highWaterMark: 0 },
  )

  const headers = new Headers(response.headers)
  headers.delete("content-encoding")
  return new Response(proxyBody, { status: response.status, statusText: response.statusText, headers })
}

export function observeScopeHeadersFetch(
  baseFetch: typeof globalThis.fetch,
  onScopeHeaderSeen: (parsed: ParsedScopeHeader) => void,
  outerSignal?: AbortSignal,
): typeof globalThis.fetch {
  return Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (outerSignal?.aborted) {
        throw abortReasonOf(outerSignal, new DOMException("Aborted", "AbortError"))
      }
      const response = await baseFetch(input, init)
      if (outerSignal?.aborted) {
        disposeOwnedBody(response.body)
        throw abortReasonOf(outerSignal, new DOMException("Aborted", "AbortError"))
      }
      const parsed = parseScopeHeader(response.headers)
      if (parsed.kind !== "absent") onScopeHeaderSeen(parsed)
      const reqSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const combined =
        reqSignal && outerSignal && reqSignal !== outerSignal
          ? AbortSignal.any([reqSignal, outerSignal])
          : (reqSignal ?? outerSignal)
      return wrapCooperativeResponse(response, combined)
    },
    { preconnect: baseFetch.preconnect },
  )
}

export function parseScopeHeader(headers?: Headers | string): ParsedScopeHeader {
  const raw = typeof headers === "string" ? headers : headers?.get(SCOPE_HEADER)
  if (raw === null || raw === undefined) return { kind: "absent" }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length !== 3) return { kind: "malformed" }
    if (parsed[0] === "ws" && typeof parsed[1] === "string" && typeof parsed[2] === "boolean") {
      return {
        kind: "valid",
        scope: JSON.stringify(["ws", parsed[1]]),
        ...(parsed[2] ? { fixedWorkspace: parsed[1] } : {}),
      }
    }
    if (parsed[0] === "dir" && typeof parsed[1] === "string" && parsed[2] === false) {
      return { kind: "valid", scope: JSON.stringify(["dir", parsed[1]]) }
    }
    return { kind: "malformed" }
  } catch {
    return { kind: "malformed" }
  }
}

function addHandledOwner(map: Map<string, Set<string>>, key: string, sessionID: string): void {
  const existing = map.get(key)
  if (existing !== undefined) {
    existing.add(sessionID)
    return
  }
  map.set(key, new Set([sessionID]))
}

export function findFixedWorkspaceConflict(
  state: NonInteractiveState,
  parsed: ParsedScopeHeader,
): string | undefined {
  if (parsed.kind !== "valid") return undefined
  if (parsed.fixedWorkspace !== undefined) {
    if (state.sawNonFixedScopeHeader) {
      return `Fixed workspace ${parsed.fixedWorkspace} conflicts with earlier non-fixed scope header`
    }
    if (state.serverFixedWorkspace !== undefined && state.serverFixedWorkspace !== parsed.fixedWorkspace) {
      return `Fixed workspace ${parsed.fixedWorkspace} conflicts with established fixed workspace ${state.serverFixedWorkspace}`
    }
    for (const confirmedWs of state.confirmedWorkspaces) {
      if (confirmedWs !== parsed.fixedWorkspace) {
        return `Fixed workspace ${parsed.fixedWorkspace} conflicts with previously confirmed workspace ${confirmedWs}`
      }
    }
    if (state.deferredPreflightRequests !== undefined) {
      for (const req of state.deferredPreflightRequests) {
        if (
          state.authorizedSessions.has(req.sessionID) &&
          req.workspace !== undefined &&
          req.workspace !== parsed.fixedWorkspace
        ) {
          const label = req.kind === "permission" ? "Permission" : "Question"
          return `${label} ${req.id} from workspace ${req.workspace} cannot be routed on fixed-workspace server ${parsed.fixedWorkspace}`
        }
      }
    }
    if (state.preFixedExplicitWorkspaces !== undefined) {
      for (const explicitWs of state.preFixedExplicitWorkspaces) {
        if (explicitWs !== parsed.fixedWorkspace) {
          return `Fixed workspace ${parsed.fixedWorkspace} conflicts with earlier explicit workspace ${explicitWs}`
        }
      }
    }
    for (const entry of state.inFlightPermissions) {
      if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) {
        return `Permission ${entry.id} targeting workspace ${entry.explicitWorkspace} cannot be resolved by fixed workspace ${parsed.fixedWorkspace}`
      }
    }
    for (const entry of state.inFlightQuestions) {
      if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) {
        return `Question ${entry.id} targeting workspace ${entry.explicitWorkspace} cannot be resolved by fixed workspace ${parsed.fixedWorkspace}`
      }
    }
    for (const entry of [
      ...state.unconfirmedHandledPermissions.values(),
      ...state.unconfirmedHandledQuestions.values(),
      ...state.unconfirmedNotFoundPermissions.values(),
      ...state.unconfirmedNotFoundQuestions.values(),
    ]) {
      if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) {
        return `Fixed workspace ${parsed.fixedWorkspace} conflicts with previously settled explicit workspace ${entry.explicitWorkspace}`
      }
    }
    return undefined
  }
  if (state.serverFixedWorkspace !== undefined) {
    return `Non-fixed scope ${parsed.scope} conflicts with established fixed workspace ${state.serverFixedWorkspace}`
  }
  return undefined
}

function recordParsedScopeFixedState(state: NonInteractiveState, parsed: ParsedScopeHeader): void {
  if (parsed.kind !== "valid") return
  if (parsed.fixedWorkspace !== undefined) {
    if (findFixedWorkspaceConflict(state, parsed) !== undefined) return
    if (!state.sawNonFixedScopeHeader && state.serverFixedWorkspace === undefined) {
      state.serverFixedWorkspace = parsed.fixedWorkspace
      for (const entry of state.inFlightPermissions) {
        if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) {
          entry.conflictingFixedWorkspace = parsed.fixedWorkspace
          continue
        }
        if (!entry.provisional && !entry.scopeConfirmed) {
          entry.scope = parsed.scope
          entry.scopeConfirmed = true
        }
      }
      for (const entry of state.inFlightQuestions) {
        if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) {
          entry.conflictingFixedWorkspace = parsed.fixedWorkspace
          continue
        }
        if (!entry.provisional && !entry.scopeConfirmed) {
          entry.scope = parsed.scope
          entry.scopeConfirmed = true
        }
      }
      for (const entry of state.unconfirmedHandledPermissions.values()) {
        if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) continue
        addHandledOwner(state.handledPermissions, replyHandledKey(entry.id, parsed.scope), entry.sessionID)
      }
      state.unconfirmedHandledPermissions.clear()
      if (state.preflightPending) {
        for (const entry of state.unconfirmedNotFoundPermissions.values()) {
          if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) continue
          const key = replyNotFoundKey(entry.id, entry.sessionID, parsed.scope)
          if (!state.notFoundPermissionRoutes.has(key)) {
            state.notFoundPermissionRoutes.add(key)
            state.preflightRouteVersion += 1
          }
        }
      }
      state.unconfirmedNotFoundPermissions.clear()
      for (const entry of state.unconfirmedHandledQuestions.values()) {
        if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) continue
        addHandledOwner(state.handledQuestions, replyHandledKey(entry.id, parsed.scope), entry.sessionID)
      }
      state.unconfirmedHandledQuestions.clear()
      if (state.preflightPending) {
        for (const entry of state.unconfirmedNotFoundQuestions.values()) {
          if (entry.explicitWorkspace !== undefined && entry.explicitWorkspace !== parsed.fixedWorkspace) continue
          const key = replyNotFoundKey(entry.id, entry.sessionID, parsed.scope)
          if (!state.notFoundQuestionRoutes.has(key)) {
            state.notFoundQuestionRoutes.add(key)
            state.preflightRouteVersion += 1
          }
        }
      }
      state.unconfirmedNotFoundQuestions.clear()
      state.preFixedExplicitWorkspaces?.clear()
    }
    return
  }
  if (state.serverFixedWorkspace === undefined) {
    state.sawNonFixedScopeHeader = true
    state.unconfirmedHandledPermissions.clear()
    state.unconfirmedNotFoundPermissions.clear()
    state.unconfirmedHandledQuestions.clear()
    state.unconfirmedNotFoundQuestions.clear()
    state.preFixedExplicitWorkspaces?.clear()
  }
}

function findNonFixedWorkspaceScopeMismatch(
  parsed: ParsedScopeHeader,
  explicitWorkspace: string | undefined,
  transportWorkspace: string | undefined,
): string | undefined {
  if (parsed.kind !== "valid" || parsed.fixedWorkspace !== undefined) return undefined
  if (explicitWorkspace !== undefined) {
    const expected = JSON.stringify(["ws", explicitWorkspace])
    if (parsed.scope !== expected) {
      return `resolved to scope ${parsed.scope} instead of explicit workspace scope ${expected}`
    }
  }
  if (transportWorkspace !== undefined) {
    const expected = JSON.stringify(["ws", transportWorkspace])
    if (parsed.scope !== expected) {
      return `resolved to scope ${parsed.scope} instead of transport workspace scope ${expected}`
    }
  }
  return undefined
}

export function learnServerScope(
  state: NonInteractiveState,
  route: RouteKey | undefined,
  headers?: Headers,
): string | undefined {
  const parsed = parseScopeHeader(headers)
  if (parsed.kind !== "absent") markScopeHeaderSeen(state)
  if (parsed.kind !== "valid") return undefined
  recordParsedScopeFixedState(state, parsed)
  const rk = route !== undefined ? routeCacheKey(route) : undefined
  const confirmedRouteScope =
    route?.workspace !== undefined && state.confirmedWorkspaces.has(route.workspace)
      ? JSON.stringify(["ws", route.workspace])
      : undefined
  const contradictsConfirmedWorkspace = confirmedRouteScope !== undefined && parsed.scope !== confirmedRouteScope
  if (rk !== undefined && !contradictsConfirmedWorkspace) {
    state.resolvedRouteScopes.set(rk, parsed.scope)
    if (route !== undefined && route.workspace === undefined && parsed.scope !== replyScopeKey(route)) {
      state.aliasRouteKeys.add(rk)
    }
    if (route?.workspace !== undefined && workspaceFromScope(parsed.scope) === route.workspace) {
      const confirmedWsScope = JSON.stringify(["ws", route.workspace])
      if (!state.confirmedWorkspaces.has(route.workspace)) {
        for (const [key, cached] of [...state.resolvedRouteScopes.entries()]) {
          if (cached === confirmedWsScope) continue
          try {
            const parsedKey: unknown = JSON.parse(key)
            if (Array.isArray(parsedKey) && parsedKey[1] === route.workspace) {
              state.resolvedRouteScopes.delete(key)
            }
          } catch {}
        }
      }
      state.confirmedWorkspaces.add(route.workspace)
    }
  }
  if (rk !== undefined && !contradictsConfirmedWorkspace) {
    const confirmedWs =
      route?.workspace !== undefined && workspaceFromScope(parsed.scope) === route.workspace
        ? route.workspace
        : undefined
    const confirmedWsScope = confirmedWs !== undefined ? JSON.stringify(["ws", confirmedWs]) : undefined
    for (const entry of state.inFlightPermissions) {
      if (entry.provisional) continue
      if (confirmedWs !== undefined && entry.transportWorkspace === confirmedWs && confirmedWsScope !== undefined) {
        entry.scope = confirmedWsScope
        entry.scopeConfirmed = true
        continue
      }
      if (!entry.scopeConfirmed && (entry.routeKey === rk || (confirmedWsScope !== undefined && entry.scope === confirmedWsScope))) {
        entry.scope = parsed.scope
        entry.scopeConfirmed = true
      }
    }
    for (const entry of state.inFlightQuestions) {
      if (entry.provisional) continue
      if (confirmedWs !== undefined && entry.transportWorkspace === confirmedWs && confirmedWsScope !== undefined) {
        entry.scope = confirmedWsScope
        entry.scopeConfirmed = true
        continue
      }
      if (!entry.scopeConfirmed && (entry.routeKey === rk || (confirmedWsScope !== undefined && entry.scope === confirmedWsScope))) {
        entry.scope = parsed.scope
        entry.scopeConfirmed = true
      }
    }
  }
  return parsed.scope
}

export function resolveEffectiveScope(state: NonInteractiveState, route?: RouteKey, headers?: Headers): string {
  const fromHeader = learnServerScope(state, route, headers)
  if (route?.workspace !== undefined && state.confirmedWorkspaces.has(route.workspace)) {
    return JSON.stringify(["ws", route.workspace])
  }
  if (fromHeader !== undefined) return fromHeader
  if (state.serverFixedWorkspace !== undefined) return JSON.stringify(["ws", state.serverFixedWorkspace])
  if (route !== undefined) {
    const learned = state.resolvedRouteScopes.get(routeCacheKey(route))
    if (learned !== undefined) return learned
  }
  return replyScopeKey(route)
}

export function transportRouteForReply(route: RouteKey | undefined, resolvedScope: string): RouteKey | undefined {
  if (route?.workspace !== undefined) return route
  try {
    const parsed: unknown = JSON.parse(resolvedScope)
    if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === "dir" && typeof parsed[1] === "string") {
      return { directory: parsed[1], workspace: undefined }
    }
  } catch {}
  return route
}

export function encodeExpectedScopeHeader(resolvedScope: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(resolvedScope)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      (parsed[0] === "ws" || parsed[0] === "dir") &&
      typeof parsed[1] === "string"
    ) {
      return JSON.stringify([parsed[0], parsed[1]]).replace(
        /[^\x20-\x7e]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
      )
    }
  } catch {}
  return undefined
}

export function concreteRouteFromScope(scope: string, fallbackDirectory?: string): RouteKey | undefined {
  try {
    const parsed: unknown = JSON.parse(scope)
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[1] !== "string") return undefined
    if (parsed[0] === "dir") return { directory: parsed[1], workspace: undefined }
    if (parsed[0] === "ws") return { directory: fallbackDirectory, workspace: parsed[1] }
  } catch {}
  return undefined
}

export function workspaceFromScope(scope: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(scope)
    if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === "ws" && typeof parsed[1] === "string") {
      return parsed[1]
    }
  } catch {}
  return undefined
}

export function recordTrustedWorkspace(
  state: NonInteractiveState,
  sessionID: string,
  workspace: string | undefined,
): void {
  if (workspace === undefined) return
  const existing = state.trustedWorkspacesBySession.get(sessionID)
  if (existing !== undefined) {
    existing.add(workspace)
    return
  }
  state.trustedWorkspacesBySession.set(sessionID, new Set([workspace]))
}

function isRoutablePreflightRoute(state: NonInteractiveState, route: RouteKey): boolean {
  return (
    state.serverFixedWorkspace === undefined ||
    route.workspace === undefined ||
    route.workspace === state.serverFixedWorkspace
  )
}

export function setSessionRoute(state: NonInteractiveState, sessionID: string, route: RouteKey): void {
  state.sessionRoutes.set(sessionID, route)
  recordTrustedWorkspace(state, sessionID, route.workspace)
  if (state.authorizedSessions.has(sessionID) && isRoutablePreflightRoute(state, route)) {
    recordPreflightRoute(state, route)
  }
}

export function authorizeSession(state: NonInteractiveState, sessionID: string): void {
  const wasAuthorized = state.authorizedSessions.has(sessionID)
  state.authorizedSessions.add(sessionID)
  if (!wasAuthorized && state.preflightPending) state.preflightRouteVersion += 1
  const route = state.sessionRoutes.get(sessionID)
  if (route !== undefined && isRoutablePreflightRoute(state, route)) recordPreflightRoute(state, route)
  const observed = state.observedExecDirsBySession.get(sessionID)
  if (observed !== undefined) {
    for (const obs of observed.values()) {
      if (isRoutablePreflightRoute(state, obs)) recordPreflightRoute(state, obs)
    }
  }
}

export function matchesSessionWorkspace(
  state: NonInteractiveState,
  sessionID: string,
  envelope: GlobalEvent,
): boolean {
  if (envelope.workspace === undefined) return true
  const expectedWs = state.serverFixedWorkspace ?? state.sessionRoutes.get(sessionID)?.workspace
  return envelope.workspace === expectedWs
}

export function matchesSessionExecutionOrigin(
  state: NonInteractiveState,
  sessionID: string,
  envelope: GlobalEvent,
  allowPriorTrusted = false,
): boolean {
  if (envelope.workspace === undefined) return true
  if (!allowPriorTrusted && state.serverFixedWorkspace !== undefined) {
    return envelope.workspace === state.serverFixedWorkspace
  }
  if (state.serverFixedWorkspace !== undefined && envelope.workspace === state.serverFixedWorkspace) return true
  if (state.sessionRoutes.get(sessionID)?.workspace === envelope.workspace) return true
  return state.trustedWorkspacesBySession.get(sessionID)?.has(envelope.workspace) === true
}

export function recordObservedExecDir(
  state: NonInteractiveState,
  sessionID: string,
  envelope: GlobalEvent,
  allowPriorTrusted = false,
): void {
  if (!state.watchedSessions.has(sessionID)) return
  const dir = envelope.directory
  if (typeof dir !== "string" || dir.length === 0 || dir === "global") return
  if (!matchesSessionExecutionOrigin(state, sessionID, envelope, allowPriorTrusted)) return
  const effectiveWs = envelope.workspace ?? state.serverFixedWorkspace
  const obsRoute: RouteKey = { directory: dir, workspace: effectiveWs }
  const key = routeCacheKey(obsRoute)
  const existing = state.observedExecDirsBySession.get(sessionID)
  if (existing !== undefined) {
    existing.set(key, obsRoute)
  }
  if (existing === undefined) {
    state.observedExecDirsBySession.set(sessionID, new Map([[key, obsRoute]]))
  }
  if (isRoutablePreflightRoute(state, obsRoute) && state.authorizedSessions.has(sessionID)) {
    recordPreflightRoute(state, obsRoute)
  }
}

const decodeUnknownJsonString = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)

function learnedDirForRoute(state: NonInteractiveState, route: RouteKey): string | undefined {
  const learned = state.resolvedRouteScopes.get(routeCacheKey(route))
  if (learned === undefined) return undefined
  const parsedOpt = decodeUnknownJsonString(learned)
  if (Option.isNone(parsedOpt)) return undefined
  const parsed = parsedOpt.value
  if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === "dir" && typeof parsed[1] === "string") {
    return parsed[1]
  }
  return undefined
}

export function matchesWatchedDisposal(
  state: NonInteractiveState,
  envelope: GlobalEvent,
  allowPriorTrusted = false,
): boolean {
  const type = envelope.payload.type
  const envWs = envelope.workspace
  if (type === "global.disposed") {
    if (envWs === undefined) return true
    if (state.serverFixedWorkspace !== undefined) {
      if (envWs === state.serverFixedWorkspace) return true
      if (!allowPriorTrusted) return false
      for (const id of state.watchedSessions) {
        if (state.trustedWorkspacesBySession.get(id)?.has(envWs) === true) return true
      }
      return false
    }
    for (const id of state.watchedSessions) {
      if (state.sessionRoutes.get(id)?.workspace === envWs) return true
      if (allowPriorTrusted && state.trustedWorkspacesBySession.get(id)?.has(envWs) === true) return true
    }
    return false
  }
  if (type === "server.instance.disposed") {
    const props = envelope.payload.properties as { readonly directory?: unknown } | undefined
    const propsDir = typeof props?.directory === "string" ? props.directory : undefined
    const disposedDir = envelope.directory && envelope.directory !== "global" ? envelope.directory : propsDir
    if (disposedDir === undefined) return false
    for (const id of state.watchedSessions) {
      const route = state.sessionRoutes.get(id)
      const routeWs = state.serverFixedWorkspace ?? route?.workspace
      const learnedDir = route !== undefined ? learnedDirForRoute(state, route) : undefined
      const routeWsMatches =
        envWs === undefined ||
        routeWs === envWs ||
        (allowPriorTrusted && state.trustedWorkspacesBySession.get(id)?.has(envWs) === true)
      if ((route?.directory === disposedDir || learnedDir === disposedDir) && routeWsMatches) {
        return true
      }
      const observed = state.observedExecDirsBySession.get(id)
      if (observed !== undefined) {
        for (const obs of observed.values()) {
          const obsWs = state.serverFixedWorkspace ?? obs.workspace
          const obsLearnedDir = learnedDirForRoute(state, obs)
          const obsWsMatches =
            envWs === undefined ||
            obsWs === envWs ||
            (allowPriorTrusted && state.trustedWorkspacesBySession.get(id)?.has(envWs) === true)
          if ((obs.directory === disposedDir || obsLearnedDir === disposedDir) && obsWsMatches) {
            return true
          }
        }
      }
    }
    return false
  }
  return false
}

export function extractSdkError(rawError: unknown, response?: Response): unknown {
  try {
    if (rawError instanceof Error) return rawError
    if (typeof rawError === "string" && rawError.length > 0) return rawError
    if (typeof rawError === "object" && rawError !== null && !Array.isArray(rawError)) {
      const s = JSON.stringify(rawError)
      if (typeof s === "string" && s !== "{}") {
        const p: unknown = JSON.parse(s)
        if (typeof p === "object" && p !== null && !Array.isArray(p)) return rawError
      }
    }
  } catch {}
  return new Error(`HTTP ${response?.status ?? "error"}`)
}

export function safeFormatRunError(rawError: unknown): string {
  try {
    const formatted = FormatErrorMessage(rawError) ?? FormatUnknownError(rawError)
    if (typeof formatted === "string" && formatted.trim().length > 0) return formatted
  } catch {}
  try {
    if (rawError instanceof Error) {
      const msg = rawError.message
      if (typeof msg === "string" && msg.trim().length > 0) return msg
    }
    if (typeof rawError === "string" && rawError.trim().length > 0) return rawError
    const text = String(rawError)
    if (typeof text === "string" && text.trim().length > 0 && text !== "[object Object]") return text
  } catch {}
  return "Unknown error"
}

export function serializeRunError(rawError: unknown, formattedText: string): Record<string, unknown> {
  const safeText = typeof formattedText === "string" && formattedText.trim().length > 0 ? formattedText : "Unknown error"
  try {
    if (rawError instanceof Error) {
      let safeName = "Error"
      try {
        const n = (rawError as { readonly name?: unknown }).name
        if (typeof n === "string" && n.length > 0) safeName = n
      } catch {}
      return { name: safeName, data: { message: safeText } }
    }
    if (typeof rawError === "object" && rawError !== null && !Array.isArray(rawError)) {
      const encoded = JSON.stringify(rawError)
      if (typeof encoded === "string" && encoded !== "{}") {
        const parsed: unknown = JSON.parse(encoded)
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          Object.keys(parsed).length > 0
        ) {
          return parsed as Record<string, unknown>
        }
      }
    }
  } catch {}
  return { name: "UnknownError", data: { message: safeText } }
}

export async function readBoundedErrorBody(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  timeoutMs = HTTP_GRACE_MS,
  maxBytes = 65_536,
  nowMs: () => number = () => performance.now(),
): Promise<string> {
  if (!body) return ""
  let reader: ReadableStreamDefaultReader<Uint8Array>
  try {
    reader = body.getReader()
  } catch {
    return ""
  }

  const startMs = nowMs()
  const decoder = new TextDecoder()
  let text = ""
  let totalBytes = 0
  let settled = false
  let bodyTimer: ReturnType<typeof setTimeout> | undefined

  return new Promise<string>((resolve) => {
    const releaseBody = () => {
      void reader.cancel().catch(() => {})
      try {
        reader.releaseLock()
      } catch {}
    }

    const finish = () => {
      if (settled) return
      settled = true
      if (bodyTimer !== undefined) {
        clearTimeout(bodyTimer)
        bodyTimer = undefined
      }
      signal.removeEventListener("abort", onAbort)
      releaseBody()
      text += decoder.decode()
      resolve(text)
    }

    const onAbort = () => finish()
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) {
      finish()
      return
    }
    bodyTimer = setTimeout(finish, timeoutMs)

    void (async () => {
      try {
        while (!settled) {
          if (Math.max(0, nowMs() - startMs) >= timeoutMs) {
            finish()
            return
          }
          const chunk = await reader.read()
          if (settled) return
          if (Math.max(0, nowMs() - startMs) >= timeoutMs) {
            finish()
            return
          }
          if (chunk.done) {
            finish()
            return
          }
          const bytes = chunk.value
          if (bytes.byteLength === 0) continue
          const room = maxBytes - totalBytes
          if (room <= 0) {
            finish()
            return
          }
          const slice = bytes.byteLength > room ? bytes.subarray(0, room) : bytes
          totalBytes += slice.byteLength
          text += decoder.decode(slice, { stream: true })
          if (totalBytes >= maxBytes) {
            finish()
            return
          }
        }
      } catch {
        finish()
      }
    })()
  })
}

export function validateSessionRecord(
  data: unknown,
  expectedID?: string,
): { readonly id: string; readonly parentID?: string; readonly directory?: string; readonly workspaceID?: string } {
  if (!isPlainRecord(data)) throw new Error("Invalid session response")
  const id = data.id
  if (typeof id !== "string" || id.length === 0 || (expectedID !== undefined && id !== expectedID)) {
    throw new Error("Invalid session response: id mismatch")
  }
  const parentID = data.parentID
  if (parentID !== undefined && (typeof parentID !== "string" || parentID.length === 0)) {
    throw new Error("Invalid session response: invalid parentID")
  }
  const directory = data.directory
  if (directory !== undefined && typeof directory !== "string") {
    throw new Error("Invalid session response: invalid directory")
  }
  const workspaceID = data.workspaceID
  if (workspaceID !== undefined && typeof workspaceID !== "string") {
    throw new Error("Invalid session response: invalid workspaceID")
  }
  return { id, parentID, directory, workspaceID }
}

// selectNonInteractiveSession
export async function selectNonInteractiveSession(
  input: SelectNonInteractiveSessionInput,
): Promise<{
  readonly id: string
  readonly directory?: string
  readonly workspaceID?: string
  readonly cwd: string
  readonly sawScopeHeader: boolean
  readonly sawNonFixedScopeHeader?: boolean
  readonly serverFixedWorkspace?: string
  readonly initialScopeHeader?: string
}> {
  const initTimeoutMs = input.initTimeoutMs ?? PREFLIGHT_TIMEOUT_MS
  const initAbort = new AbortController()
  let timedOut = false
  let initTimer: ReturnType<typeof setTimeout> | undefined
  const deadlinePromise = new Promise<never>((_, reject) => {
    initTimer = setTimeout(() => {
      timedOut = true
      const err = new DOMException("Bootstrap timed out", "TimeoutError")
      initAbort.abort(err)
      reject(err)
    }, initTimeoutMs)
    initTimer.unref?.()
  })

  let sawScopeHeader = false
  let sawNonFixedScopeHeader = false
  let serverFixedWorkspace: string | undefined
  let scopeConflictError: Error | undefined
  const observedFetch = observeScopeHeadersFetch(
    input.httpFetch,
    (parsed) => {
      sawScopeHeader = true
      if (parsed.kind !== "valid") return
      if (parsed.fixedWorkspace !== undefined) {
        if (sawNonFixedScopeHeader) {
          scopeConflictError ??= new Error(
            `Fixed workspace ${parsed.fixedWorkspace} conflicts with earlier non-fixed scope header`,
          )
          initAbort.abort(scopeConflictError)
          return
        }
        if (serverFixedWorkspace !== undefined && serverFixedWorkspace !== parsed.fixedWorkspace) {
          scopeConflictError ??= new Error(
            `Fixed workspace ${parsed.fixedWorkspace} conflicts with established fixed workspace ${serverFixedWorkspace}`,
          )
          initAbort.abort(scopeConflictError)
          return
        }
        serverFixedWorkspace = parsed.fixedWorkspace
        return
      }
      if (serverFixedWorkspace !== undefined) {
        scopeConflictError ??= new Error(
          `Non-fixed scope ${parsed.scope} conflicts with established fixed workspace ${serverFixedWorkspace}`,
        )
        initAbort.abort(scopeConflictError)
        return
      }
      sawNonFixedScopeHeader = true
    },
    initAbort.signal,
  )

  const withReqAbort = async <T>(fn: (reqSignal: AbortSignal) => Promise<T>): Promise<T> => {
    if (scopeConflictError !== undefined) throw scopeConflictError
    if (timedOut || initAbort.signal.aborted) {
      throw abortReasonOf(initAbort.signal, new DOMException("Bootstrap timed out", "TimeoutError"))
    }
    const reqAbort = new AbortController()
    const reqSignal = AbortSignal.any([initAbort.signal, reqAbort.signal])
    try {
      const res = await fn(reqSignal)
      if (scopeConflictError !== undefined) throw scopeConflictError
      if (timedOut || initAbort.signal.aborted) {
        throw abortReasonOf(initAbort.signal, new DOMException("Bootstrap timed out", "TimeoutError"))
      }
      return res
    } catch (err) {
      if (scopeConflictError !== undefined) throw scopeConflictError
      if (timedOut || initAbort.signal.aborted) {
        throw abortReasonOf(initAbort.signal, new DOMException("Bootstrap timed out", "TimeoutError"))
      }
      throw err
    } finally {
      reqAbort.abort()
    }
  }

  const workPromise = (async () => {
    let selected:
      | {
          readonly id: string
          readonly directory?: string
          readonly workspaceID?: string
          readonly initialScopeHeader?: string
        }
      | undefined

    const requestedSessionID = input.args.session
    if (requestedSessionID) {
      const currentRes = await withReqAbort((reqSignal) =>
        input.sdk.session.get(
          { sessionID: requestedSessionID },
          { throwOnError: true, signal: reqSignal, parseAs: "json", fetch: observedFetch },
        ),
      ).catch((err) => {
        if (
          typeof err === "object" &&
          err !== null &&
          ((err as { readonly status?: unknown }).status === 404 ||
            (err as { readonly name?: unknown }).name === "NotFoundError" ||
            ((err as { readonly response?: { readonly status?: unknown } }).response?.status === 404))
        ) {
          throw new Error("Session not found")
        }
        throw err
      })
      const current = validateSessionRecord(currentRes.data, requestedSessionID)
      if (input.args.fork) {
        const forkRes = await withReqAbort((reqSignal) =>
          input.sdk.session.fork(
            { sessionID: requestedSessionID },
            { throwOnError: true, signal: reqSignal, redirect: "manual", parseAs: "json", fetch: observedFetch },
          ),
        )
        const forked = validateSessionRecord(forkRes.data)
        if (forked.id === requestedSessionID) {
          throw new Error("Invalid session.fork response: forked session matches source")
        }
        selected = {
          id: forked.id,
          directory: forked.directory ?? current.directory,
          workspaceID: forked.workspaceID,
          initialScopeHeader: forkRes.response?.headers.get(SCOPE_HEADER) ?? undefined,
        }
      }
      if (!selected) {
        selected = {
          id: current.id,
          directory: current.directory,
          workspaceID: current.workspaceID,
          initialScopeHeader: currentRes.response?.headers.get(SCOPE_HEADER) ?? undefined,
        }
      }
    }

    if (!selected && input.args.continue) {
      const listRes = await withReqAbort((reqSignal) =>
        input.sdk.session.list(undefined, {
          throwOnError: true,
          signal: reqSignal,
          parseAs: "json",
          fetch: observedFetch,
        }),
      )
      if (!Array.isArray(listRes.data)) throw new Error("Invalid session.list response")
      const items = listRes.data.map((raw) => validateSessionRecord(raw))
      const base = items.find((item) => !item.parentID)
      if (base && input.args.fork) {
        const baseID = base.id
        const forkRes = await withReqAbort((reqSignal) =>
          input.sdk.session.fork(
            { sessionID: baseID },
            { throwOnError: true, signal: reqSignal, redirect: "manual", parseAs: "json", fetch: observedFetch },
          ),
        )
        const forked = validateSessionRecord(forkRes.data)
        if (forked.id === baseID) {
          throw new Error("Invalid session.fork response: forked session matches source")
        }
        selected = {
          id: forked.id,
          directory: forked.directory ?? base.directory,
          workspaceID: forked.workspaceID,
          initialScopeHeader: forkRes.response?.headers.get(SCOPE_HEADER) ?? undefined,
        }
      }
      if (base && !selected) {
        selected = {
          id: base.id,
          directory: base.directory,
          workspaceID: base.workspaceID,
          initialScopeHeader: undefined,
        }
      }
    }

    if (!selected) {
      const createRes = await withReqAbort((reqSignal) =>
        input.sdk.session.create(
          { title: input.title, permission: [...input.rules] },
          { throwOnError: true, signal: reqSignal, redirect: "manual", parseAs: "json", fetch: observedFetch },
        ),
      )
      const created = validateSessionRecord(createRes.data)
      selected = {
        id: created.id,
        directory: created.directory,
        workspaceID: created.workspaceID,
        initialScopeHeader: createRes.response?.headers.get(SCOPE_HEADER) ?? undefined,
      }
    }

    const resolveCwd = async (): Promise<string> => {
      if (!input.attach) return input.directory ?? input.root
      const known = input.directory ?? selected.directory
      if (known !== undefined) return known
      const pathRes = await withReqAbort((reqSignal) =>
        input.sdk.path.get(undefined, {
          throwOnError: true,
          signal: reqSignal,
          parseAs: "json",
          fetch: observedFetch,
        }),
      )
      if (!isPlainRecord(pathRes.data) || typeof pathRes.data.directory !== "string" || pathRes.data.directory.length === 0) {
        throw new Error("Failed to resolve remote directory")
      }
      return pathRes.data.directory
    }
    const cwd = await resolveCwd()
    if (scopeConflictError !== undefined) throw scopeConflictError

    return {
      id: selected.id,
      directory: selected.directory,
      workspaceID: selected.workspaceID,
      cwd,
      sawScopeHeader,
      ...(sawNonFixedScopeHeader ? { sawNonFixedScopeHeader: true } : {}),
      ...(serverFixedWorkspace !== undefined ? { serverFixedWorkspace } : {}),
      ...(selected.initialScopeHeader !== undefined ? { initialScopeHeader: selected.initialScopeHeader } : {}),
    }
  })()

  void workPromise.catch(() => {})
  try {
    return await Promise.race([workPromise, deadlinePromise])
  } finally {
    if (initTimer !== undefined) clearTimeout(initTimer)
    initAbort.abort()
  }
}

// resolveAgent
export async function resolveAgent(
  input: NonInteractiveInput,
  httpFetch: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<{
  readonly agent: string | undefined
  readonly sawScopeHeader: boolean
  readonly sawNonFixedScopeHeader?: boolean
  readonly serverFixedWorkspace?: string
}> {
  if (!input.agent) return { agent: undefined, sawScopeHeader: false }
  const name = input.agent
  if (!input.attach) {
    if (!input.localAgent) throw new Error("Missing local agent context")
    let entry: Agent.Info | undefined
    try {
      entry = await Effect.runPromise(
        input.localAgent.agentSvc.get(name).pipe(Effect.provideService(InstanceRef, input.localAgent.localInstance)),
        { signal },
      )
    } catch (err) {
      if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
      throw err
    }
    if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
    if (!entry) {
      UI.println(
        UI.Style.TEXT_WARNING_BOLD + "!",
        UI.Style.TEXT_NORMAL,
        `agent "${name}" not found. Falling back to default agent`,
      )
      return { agent: undefined, sawScopeHeader: false }
    }
    if (entry.mode === "subagent") {
      UI.println(
        UI.Style.TEXT_WARNING_BOLD + "!",
        UI.Style.TEXT_NORMAL,
        `agent "${name}" is a subagent, not a primary agent. Falling back to default agent`,
      )
      return { agent: undefined, sawScopeHeader: false }
    }
    return { agent: name, sawScopeHeader: false }
  }

  const agentAbort = new AbortController()
  const agentSignal = AbortSignal.any([signal, agentAbort.signal])
  try {
    const res = await input.client.app.agents(undefined, {
      throwOnError: true,
      signal: agentSignal,
      parseAs: "json",
      fetch: httpFetch,
    })
    if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
    if (!Array.isArray(res.data)) throw new Error("Invalid app.agents response")
    const agents: Array<{ readonly name: string; readonly mode: string }> = []
    for (const raw of res.data) {
      if (
        !isPlainRecord(raw) ||
        typeof raw.name !== "string" ||
        raw.name.length === 0 ||
        typeof raw.mode !== "string" ||
        !VALID_AGENT_MODES.has(raw.mode)
      ) {
        throw new Error("Invalid app.agents response")
      }
      agents.push({ name: raw.name, mode: raw.mode })
    }
    const parsed = parseScopeHeader(res.response?.headers)
    const sawScopeHeader = parsed.kind !== "absent"
    const sawNonFixedScopeHeader = parsed.kind === "valid" && parsed.fixedWorkspace === undefined
    const serverFixedWorkspace = parsed.kind === "valid" ? parsed.fixedWorkspace : undefined
    const entry = agents.find((item) => item.name === name)
    if (!entry) {
      UI.println(
        UI.Style.TEXT_WARNING_BOLD + "!",
        UI.Style.TEXT_NORMAL,
        `agent "${name}" not found. Falling back to default agent`,
      )
      return {
        agent: undefined,
        sawScopeHeader,
        ...(sawNonFixedScopeHeader ? { sawNonFixedScopeHeader: true } : {}),
        ...(serverFixedWorkspace !== undefined ? { serverFixedWorkspace } : {}),
      }
    }
    if (entry.mode === "subagent") {
      UI.println(
        UI.Style.TEXT_WARNING_BOLD + "!",
        UI.Style.TEXT_NORMAL,
        `agent "${name}" is a subagent, not a primary agent. Falling back to default agent`,
      )
      return {
        agent: undefined,
        sawScopeHeader,
        ...(sawNonFixedScopeHeader ? { sawNonFixedScopeHeader: true } : {}),
        ...(serverFixedWorkspace !== undefined ? { serverFixedWorkspace } : {}),
      }
    }
    return {
      agent: name,
      sawScopeHeader,
      ...(sawNonFixedScopeHeader ? { sawNonFixedScopeHeader: true } : {}),
      ...(serverFixedWorkspace !== undefined ? { serverFixedWorkspace } : {}),
    }
  } catch (err) {
    if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
    throw err
  } finally {
    agentAbort.abort()
  }
}

// shareNonInteractive
export async function shareNonInteractive(
  input: NonInteractiveInput,
  httpFetch: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<{
  readonly sawScopeHeader: boolean
  readonly sawNonFixedScopeHeader?: boolean
  readonly serverFixedWorkspace?: string
  readonly valid?: { readonly scope: string; readonly fixedWorkspace?: string }
}> {
  let cfgData: unknown
  let sawScopeHeader = false
  let sawNonFixedScopeHeader = false
  let serverFixedWorkspace: string | undefined
  let scopeConflictError: Error | undefined
  const recordHeaderFixedState = (parsed: ParsedScopeHeader) => {
    if (parsed.kind !== "absent") sawScopeHeader = true
    if (parsed.kind !== "valid") return
    if (parsed.fixedWorkspace !== undefined) {
      if (sawNonFixedScopeHeader) {
        scopeConflictError ??= new Error(
          `Fixed workspace ${parsed.fixedWorkspace} conflicts with earlier non-fixed scope header`,
        )
        throw scopeConflictError
      }
      if (serverFixedWorkspace !== undefined && serverFixedWorkspace !== parsed.fixedWorkspace) {
        scopeConflictError ??= new Error(
          `Fixed workspace ${parsed.fixedWorkspace} conflicts with established fixed workspace ${serverFixedWorkspace}`,
        )
        throw scopeConflictError
      }
      serverFixedWorkspace = parsed.fixedWorkspace
      return
    }
    if (serverFixedWorkspace !== undefined) {
      scopeConflictError ??= new Error(
        `Non-fixed scope ${parsed.scope} conflicts with established fixed workspace ${serverFixedWorkspace}`,
      )
      throw scopeConflictError
    }
    sawNonFixedScopeHeader = true
  }
  const cfgAbort = new AbortController()
  const cfgSignal = AbortSignal.any([signal, cfgAbort.signal])
  try {
    const cfg = await input.client.config.get(undefined, {
      throwOnError: true,
      signal: cfgSignal,
      parseAs: "json",
      fetch: httpFetch,
    })
    if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
    cfgData = cfg.data
    if (cfgData !== undefined && !isPlainRecord(cfgData)) {
      throw new Error("Invalid config.get response")
    }
    if (cfgData !== undefined) {
      const shareField = (cfgData as Record<string, unknown>).share
      if (shareField !== undefined && (typeof shareField !== "string" || !VALID_SHARE_MODES.has(shareField))) {
        throw new Error("Invalid config.get response")
      }
    }
    recordHeaderFixedState(parseScopeHeader(cfg.response?.headers))
  } catch (err) {
    if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
    throw err
  } finally {
    cfgAbort.abort()
  }

  const fixedSummary = () => ({
    sawScopeHeader,
    ...(sawNonFixedScopeHeader ? { sawNonFixedScopeHeader: true } : {}),
    ...(serverFixedWorkspace !== undefined ? { serverFixedWorkspace } : {}),
  })
  if (!cfgData) return fixedSummary()
  const cfgShare = (cfgData as { readonly share?: string }).share
  if (cfgShare !== "auto" && !input.autoShare && !input.share) return fixedSummary()

  let shareValid: { readonly scope: string; readonly fixedWorkspace?: string } | undefined
  const shareAbort = new AbortController()
  const shareSignal = AbortSignal.any([signal, shareAbort.signal])
  const captureShareHeaders = (headers?: Headers) => {
    const parsed = parseScopeHeader(headers)
    recordHeaderFixedState(parsed)
    if (parsed.kind === "valid") {
      shareValid = {
        scope: parsed.scope,
        ...(parsed.fixedWorkspace !== undefined ? { fixedWorkspace: parsed.fixedWorkspace } : {}),
      }
    }
  }
  const shareFetch: typeof globalThis.fetch = Object.assign(
    async (reqInput: RequestInfo | URL, init?: RequestInit) => {
      const response = await httpFetch(reqInput, init)
      captureShareHeaders(response.headers)
      return response
    },
    { preconnect: httpFetch.preconnect },
  )

  try {
    const res = await input.client.session.share(
      { sessionID: input.sessionID },
      { signal: shareSignal, redirect: "manual", parseAs: "text", fetch: shareFetch },
    )
    if (scopeConflictError !== undefined) throw scopeConflictError
    if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
    captureShareHeaders(res.response?.headers)
    if (res.error !== undefined || (res.response !== undefined && !res.response.ok)) {
      const msg = safeFormatRunError(extractSdkError(res.error, res.response))
      if (msg.includes("disabled") || cfgShare === "disabled") {
        UI.println(UI.Style.TEXT_DANGER_BOLD + "!  " + (msg.includes("disabled") ? msg : "Sharing is disabled in configuration"))
      }
      return { ...fixedSummary(), ...(shareValid !== undefined ? { valid: shareValid } : {}) }
    }
    const rawBody: unknown = res.data
    let parsedBody: unknown = rawBody
    if (typeof rawBody === "string") {
      try {
        parsedBody = rawBody.trim().length > 0 ? JSON.parse(rawBody) : undefined
      } catch {
        parsedBody = undefined
      }
    }
    if (isPlainRecord(parsedBody) && isPlainRecord(parsedBody.share)) {
      const shareUrl = parsedBody.share.url
      if (typeof shareUrl === "string" && shareUrl.length > 0) {
        UI.println(UI.Style.TEXT_INFO_BOLD + "~  " + shareUrl)
      }
    }
    if (scopeConflictError !== undefined) throw scopeConflictError
    return { ...fixedSummary(), ...(shareValid !== undefined ? { valid: shareValid } : {}) }
  } catch (err) {
    if (scopeConflictError !== undefined) throw scopeConflictError
    if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
    const msg = safeFormatRunError(err)
    if (msg.includes("disabled") || cfgShare === "disabled") {
      UI.println(UI.Style.TEXT_DANGER_BOLD + "!  " + (msg.includes("disabled") ? msg : "Sharing is disabled in configuration"))
    }
    return { ...fixedSummary(), ...(shareValid !== undefined ? { valid: shareValid } : {}) }
  } finally {
    shareAbort.abort()
  }
}

// resolveWatchRoot
export async function resolveWatchRoot(
  client: OpencodeClient,
  sessionID: string,
  initialRoute: RouteKey,
  httpFetch: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<RootResolution> {
  const visited = new Set<string>()
  const ancestors: string[] = []
  const ancestorParents = new Map<string, string | undefined>()
  const ancestorRoutes = new Map<string, RouteKey>()
  const extraPreflightRoutes: RouteKey[] = []
  const observedHeaderScopes: string[] = []
  let sawScopeHeader = false
  let sawNonFixedScopeHeader = false
  let serverFixedWorkspace: string | undefined
  let watchRootID = sessionID
  let isCyclicAncestry = false
  let cur = sessionID

  while (true) {
    if (visited.has(cur)) {
      const start = ancestors.indexOf(cur)
      const cycle = ancestors.slice(start)
      watchRootID = cycle.reduce((min, id) => (id < min ? id : min), cycle[0]!)
      isCyclicAncestry = true
      break
    }
    if (ancestors.length >= MAX_HOPS) {
      throw new Error("Session ancestor chain exceeded 1024 hops")
    }
    visited.add(cur)
    ancestors.push(cur)

    const hopAbort = new AbortController()
    const hopSignal = AbortSignal.any([signal, hopAbort.signal])
    try {
      const res = await client.session.get(
        { sessionID: cur },
        { throwOnError: true, signal: hopSignal, parseAs: "json", fetch: httpFetch },
      )
      if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
      const sess = validateSessionRecord(res.data, cur)
      ancestorParents.set(cur, sess.parentID)
      const bodyRoute: RouteKey = {
        directory: sess.directory ?? (cur === sessionID ? initialRoute.directory : undefined),
        workspace: sess.workspaceID,
      }
      ancestorRoutes.set(cur, bodyRoute)

      const parsedScope = parseScopeHeader(res.response?.headers)
      if (parsedScope.kind !== "absent") sawScopeHeader = true
      if (parsedScope.kind === "valid") {
        if (parsedScope.fixedWorkspace !== undefined) {
          if (sawNonFixedScopeHeader) {
            throw new Error(
              `Fixed workspace ${parsedScope.fixedWorkspace} conflicts with earlier non-fixed scope header`,
            )
          }
          if (serverFixedWorkspace !== undefined && serverFixedWorkspace !== parsedScope.fixedWorkspace) {
            throw new Error(
              `Fixed workspace ${parsedScope.fixedWorkspace} conflicts with established fixed workspace ${serverFixedWorkspace}`,
            )
          }
          serverFixedWorkspace = parsedScope.fixedWorkspace
        }
        if (parsedScope.fixedWorkspace === undefined) {
          if (serverFixedWorkspace !== undefined) {
            throw new Error(
              `Non-fixed scope ${parsedScope.scope} conflicts with established fixed workspace ${serverFixedWorkspace}`,
            )
          }
          sawNonFixedScopeHeader = true
        }
        if (cur === sessionID) {
          if (!observedHeaderScopes.includes(parsedScope.scope)) observedHeaderScopes.push(parsedScope.scope)
          if (parsedScope.fixedWorkspace === undefined) {
            try {
              const pair: unknown = JSON.parse(parsedScope.scope)
              if (Array.isArray(pair) && pair.length === 2 && typeof pair[1] === "string") {
                if (pair[0] === "ws" && pair[1] !== bodyRoute.workspace) {
                  extraPreflightRoutes.push({ directory: bodyRoute.directory, workspace: pair[1] })
                }
                if (pair[0] === "dir" && (bodyRoute.workspace !== undefined || pair[1] !== bodyRoute.directory)) {
                  extraPreflightRoutes.push({ directory: pair[1], workspace: undefined })
                }
              }
            } catch {}
          }
        }
      }

      if (!sess.parentID) {
        watchRootID = cur
        break
      }
      cur = sess.parentID
    } catch (err) {
      if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
      throw err
    } finally {
      hopAbort.abort()
    }
  }

  return {
    watchRootID,
    ancestorChain: ancestors,
    isCyclicAncestry,
    ancestorParents,
    ancestorRoutes,
    extraPreflightRoutes,
    observedHeaderScopes,
    sawScopeHeader,
    ...(sawNonFixedScopeHeader ? { sawNonFixedScopeHeader: true } : {}),
    ...(serverFixedWorkspace !== undefined ? { serverFixedWorkspace } : {}),
  }
}

// hydrateTree
export async function hydrateTree(
  client: OpencodeClient,
  state: NonInteractiveState,
  ancestorParents: ReadonlyMap<string, string | undefined>,
  httpFetch: typeof globalThis.fetch,
  signal: AbortSignal,
  initialRoute?: RouteKey,
): Promise<void> {
  const queue: string[] = [state.watchRootID]
  const seen = new Set<string>([state.watchRootID])
  const observedParent = new Map<string, string | undefined>(ancestorParents)
  let head = 0
  state.watchedSessions.add(state.watchRootID)

  while (head < queue.length) {
    const id = queue[head++]!
    const hopAbort = new AbortController()
    const hopSignal = AbortSignal.any([signal, hopAbort.signal])
    try {
      const res = await client.session.children(
        { sessionID: id },
        { throwOnError: true, signal: hopSignal, parseAs: "json", fetch: httpFetch },
      )
      if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
      if (!Array.isArray(res.data)) throw new Error("Invalid session.children response")
      const children = res.data.map((rawChild) => {
        const child = validateSessionRecord(rawChild)
        if (child.parentID !== id) {
          throw new Error(`Invalid session.children response: child ${child.id} parentID mismatch`)
        }
        if (observedParent.has(child.id) && observedParent.get(child.id) !== id) {
          throw new Error(`Invalid session.children response: conflicting parent for ${child.id}`)
        }
        return child
      })
      for (const [ancID, expectedParent] of ancestorParents) {
        if (expectedParent === id && !children.some((c) => c.id === ancID)) {
          throw new Error(`Invalid session.children response: missing confirmed ancestor child ${ancID} under ${id}`)
        }
      }

      const parsedScope = parseScopeHeader(res.response?.headers)
      if (parsedScope.kind !== "absent") markScopeHeaderSeen(state)
      if (parsedScope.kind === "valid") {
        const conflict = findFixedWorkspaceConflict(state, parsedScope)
        if (conflict !== undefined) throw new Error(conflict)
        recordParsedScopeFixedState(state, parsedScope)
        recordTrustedWorkspace(state, id, workspaceFromScope(parsedScope.scope))
        if (
          initialRoute !== undefined &&
          initialRoute.workspace === undefined &&
          parsedScope.scope !== replyScopeKey(initialRoute)
        ) {
          state.aliasRouteKeys.add(routeCacheKey(initialRoute))
        }
        if (state.authorizedSessions.has(id)) {
          state.observedPreflightScopes.add(parsedScope.scope)
          const concrete = concreteRouteFromScope(parsedScope.scope, state.sessionRoutes.get(id)?.directory)
          if (concrete !== undefined && isRoutablePreflightRoute(state, concrete)) {
            recordPreflightRoute(state, concrete)
          }
        }
      }

      for (const child of children) {
        observedParent.set(child.id, id)
        const childRoute: RouteKey = { directory: child.directory, workspace: child.workspaceID }
        state.watchedSessions.add(child.id)
        setSessionRoute(state, child.id, childRoute)
        if (!state.isCyclicAncestry && state.authorizedSessions.has(id) && !state.ancestorChain.includes(child.id)) {
          authorizeSession(state, child.id)
        }
        if (!seen.has(child.id)) {
          seen.add(child.id)
          queue.push(child.id)
        }
      }
    } catch (err) {
      if (signal.aborted) throw abortReasonOf(signal, new DOMException("Aborted", "AbortError"))
      throw err
    } finally {
      hopAbort.abort()
    }
  }

  for (const ancID of state.ancestorChain) {
    if (!seen.has(ancID)) {
      throw new Error(`Incomplete tree hydration: ancestor ${ancID} was not visited`)
    }
  }
}

// evaluateRunLoop (pure 4-branch decision function)
export function evaluateRunLoop(input: RunLoopInput): RunLoopDecision {
  if (
    input.streamClosed ||
    input.disposed ||
    input.preflightFailed ||
    input.bufferOverflow ||
    input.admissionTimedOut ||
    input.httpSettleTimedOut ||
    input.busyIdleMismatchTimedOut
  ) {
    if (input.aborting) {
      return input.abortReason === "reply_failed" ? "finish_error" : "finish_abandoned"
    }
    if (
      input.phase === "online" &&
      input.streamClosed &&
      !input.disposed &&
      !input.preflightFailed &&
      !input.bufferOverflow &&
      !input.admissionTimedOut &&
      !input.httpSettleTimedOut &&
      !input.busyIdleMismatchTimedOut &&
      input.requestAdmittedOnStream &&
      input.httpSettled &&
      !input.selectedBusy &&
      input.treeActive === 0 &&
      input.pendingReplies === 0 &&
      !input.httpFailed &&
      !input.hasError
    ) {
      return "finish_clean"
    }
    return "finish_error"
  }

  if (input.aborting) {
    if (
      (input.abortPostConfirmed &&
        input.pendingReplies === 0 &&
        ((input.requestAdmittedOnStream && input.treeActive === 0) ||
          (!input.requestAdmittedOnStream &&
            input.abortReason === "reply_failed" &&
            (input.treeActive === undefined || input.treeActive === 0)))) ||
      input.abortGraceExpired
    ) {
      return input.abortReason === "reply_failed" ? "finish_error" : "finish_abandoned"
    }
    return "continue"
  }

  if (input.httpFailed) {
    if (!input.requestAdmittedOnStream) return "finish_error"
    if (input.pendingReplies === 0 && (input.treeActive === 0 || input.httpGraceExpired)) return "finish_error"
    return "continue"
  }

  if (
    input.phase === "online" &&
    input.requestAdmittedOnStream &&
    input.httpSettled &&
    !input.selectedBusy &&
    input.treeActive === 0 &&
    input.pendingReplies === 0
  ) {
    return input.hasError ? "finish_error" : "finish_clean"
  }
  return "continue"
}

// recordAndEmitError
export function recordAndEmitError(
  state: NonInteractiveState,
  rawError: unknown,
  formattedText: string,
  emit: EmitFn,
): void {
  const safeText = typeof formattedText === "string" && formattedText.trim().length > 0 ? formattedText : "Unknown error"
  state.error = state.error ? state.error + EOL + safeText : safeText
  if (state.errorRendered) return
  state.errorRendered = true
  const normalized = serializeRunError(rawError, safeText)
  if (!emit("error", { error: normalized })) UI.error(safeText)
}

// renderToolSync
export function renderToolSync(
  toolInfoFn: typeof toolInlineInfo,
  part: ToolPart,
  isError: boolean,
): void {
  if (!isError) {
    try {
      const next = toolInfoFn(part)
      if (next.mode === "block") {
        block(next, next.body)
        return
      }
      inline(next)
    } catch {
      inline({ icon: "\u2699", title: part.tool })
    }
    return
  }
  try {
    const next = toolInfoFn(part)
    inline({
      icon: "✗",
      title: `${next.title} failed`,
      ...(next.description ? { description: next.description } : {}),
    })
  } catch {
    inline({ icon: "✗", title: `${part.tool} failed` })
  }
}

function isValidPendingList(data: unknown): data is ReadonlyArray<{ readonly id: string; readonly sessionID: string }> {
  return (
    Array.isArray(data) &&
    data.every(
      (item) =>
        isPlainRecord(item) &&
        typeof item.id === "string" &&
        item.id.length > 0 &&
        typeof item.sessionID === "string" &&
        item.sessionID.length > 0,
    )
  )
}

function clearRuntimeTimers(state: NonInteractiveState): void {
  const timers = [
    state.preflightTimer,
    state.admissionWaitTimer,
    state.ceilingTimer,
    state.abortGraceTimer,
    state.httpGraceTimer,
    state.httpSettleWaitTimer,
    state.busyIdleMismatchTimer,
    state.streamLivenessTimer,
  ]
  state.preflightTimer = undefined
  state.admissionWaitTimer = undefined
  state.ceilingTimer = undefined
  state.ceilingDeadlineMs = undefined
  state.abortGraceTimer = undefined
  state.httpGraceTimer = undefined
  state.httpSettleWaitTimer = undefined
  state.httpSettleDeadlineMs = undefined
  state.busyIdleMismatchTimer = undefined
  state.busyIdleMismatchDeadlineMs = undefined
  state.streamLivenessTimer = undefined
  for (const t of timers) {
    if (t !== undefined) clearTimeout(t)
  }
  for (const t of state.pendingMoveTimers) clearTimeout(t)
  state.pendingMoveTimers.clear()
}

// executeNonInteractive
export async function executeNonInteractive(input: NonInteractiveInput): Promise<void> {
  const loadToolInlineInfo = async () => {
    const { toolInlineInfo } = await import("./tool")
    return toolInlineInfo
  }
  const toolInlineInfo = input.format === "json" ? undefined : await loadToolInlineInfo()
  const emit: EmitFn = (type, data) => {
    if (input.format === "json") {
      process.stdout.write(JSON.stringify({ type, timestamp: Date.now(), sessionID: input.sessionID, ...data }) + EOL)
      return true
    }
    return false
  }

  const ceilingMs = parseCeilingMs(process.env["OPENCODE_RUN_AGENT_WAIT_MS"])
  const streamAbort = new AbortController()
  let acceptedHeaderlessConfirmedReply = false
  const deferredPreflightRequests: Array<{
    readonly kind: "permission" | "question"
    readonly id: string
    readonly sessionID: string
    readonly workspace: string | undefined
  }> = []

  const state: NonInteractiveState = {
    selectedSessionID: input.sessionID,
    requestMessageID: MessageID.ascending(),
    ceilingMs,
    phase: "buffering",
    streamClosed: false,
    disposed: false,
    preflightFailed: false,
    bufferOverflow: false,
    admissionTimedOut: false,
    httpSettleTimedOut: false,
    busyIdleMismatchTimedOut: false,
    aborting: false,
    abortReason: undefined,
    abortPostConfirmed: false,
    abortGraceExpired: false,
    httpSubmitFailed: false,
    httpFailed: false,
    httpSettled: false,
    httpGraceExpired: false,
    requestAdmittedOnStream: false,
    selectedIdle: false,
    selectedBusy: false,
    treeActive: undefined,
    watchRootID: input.sessionID,
    ancestorChain: [],
    isCyclicAncestry: false,
    watchedSessions: new Set([input.sessionID]),
    authorizedSessions: new Set([input.sessionID]),
    sessionRoutes: new Map(),
    trustedWorkspacesBySession: new Map(),
    observedExecDirsBySession: new Map(),
    activeMoveConfirm: undefined,
    moveConfirmQueue: [],
    pendingMoveTimers: new Set(),
    inFlightMovePrefetches: new Set(),
    replayingMoveConfirmations: 0,
    preflightRoutes: new Map(),
    preflightRouteVersion: 0,
    preflightPending: true,
    resolvedRouteScopes: new Map(),
    confirmedWorkspaces: new Set(),
    preFixedExplicitWorkspaces: new Set(),
    deferredPreflightRequests,
    aliasRouteKeys: new Set(),
    observedPreflightScopes: new Set(),
    reconciledBothScopes: new Set(),
    sawAnyScopeHeader: input.initialSawScopeHeader === true,
    sawNonFixedScopeHeader:
      input.initialServerFixedWorkspace === undefined && input.initialSawNonFixedScopeHeader === true,
    serverFixedWorkspace: input.initialServerFixedWorkspace,
    inFlightPermissions: new Set(),
    handledPermissions: new Map(),
    unconfirmedHandledPermissions: new Map(),
    unconfirmedNotFoundPermissions: new Map(),
    notFoundPermissionRoutes: new Set(),
    inFlightQuestions: new Set(),
    handledQuestions: new Map(),
    unconfirmedHandledQuestions: new Map(),
    unconfirmedNotFoundQuestions: new Map(),
    notFoundQuestionRoutes: new Set(),
    nextReplySeq: 0,
    nextEventSeq: 0,
    pendingReplyKeys: new Set(),
    pendingReplyTasks: new Set(),
    toggles: new Map(),
    buffer: [],
    error: undefined,
    errorRendered: false,
    terminated: false,
    decision: undefined,
  }

  const ensureFixedWorkspacePreflightRoute = (): void => {
    if (state.serverFixedWorkspace === undefined) return
    const fixedScope = JSON.stringify(["ws", state.serverFixedWorkspace])
    state.observedPreflightScopes.add(fixedScope)
    recordPreflightRoute(state, {
      directory: input.initialRoute.directory,
      workspace: state.serverFixedWorkspace,
    })
  }

  let initialScopeConflict: string | undefined =
    input.initialServerFixedWorkspace !== undefined && input.initialSawNonFixedScopeHeader === true
      ? `Fixed workspace ${input.initialServerFixedWorkspace} conflicts with earlier non-fixed scope header`
      : undefined

  if (isRoutablePreflightRoute(state, input.initialRoute)) recordPreflightRoute(state, input.initialRoute)
  if (initialScopeConflict === undefined) ensureFixedWorkspacePreflightRoute()
  if (input.initialScopeHeader !== undefined) {
    const parsedInitial = parseScopeHeader(input.initialScopeHeader)
    if (parsedInitial.kind !== "absent") markScopeHeaderSeen(state)
    const conflict = findFixedWorkspaceConflict(state, parsedInitial)
    if (conflict !== undefined) {
      initialScopeConflict ??= conflict
    }
    if (initialScopeConflict === undefined && parsedInitial.kind === "valid") {
      recordParsedScopeFixedState(state, parsedInitial)
      ensureFixedWorkspacePreflightRoute()
      const initialWs = workspaceFromScope(parsedInitial.scope)
      recordTrustedWorkspace(state, state.selectedSessionID, initialWs)
      if (initialWs !== undefined) state.confirmedWorkspaces.add(initialWs)
      state.observedPreflightScopes.add(parsedInitial.scope)
      if (
        input.initialRoute.workspace === undefined &&
        parsedInitial.scope !== replyScopeKey(input.initialRoute)
      ) {
        state.aliasRouteKeys.add(routeCacheKey(input.initialRoute))
      }
      const concrete = concreteRouteFromScope(parsedInitial.scope, input.initialRoute.directory)
      if (concrete !== undefined && isRoutablePreflightRoute(state, concrete)) {
        recordPreflightRoute(state, concrete)
      }
    }
  }

  const failIfHeaderlessConfirmedReplyInvalidated = (): boolean => {
    if (!acceptedHeaderlessConfirmedReply || !state.sawAnyScopeHeader) return false
    acceptedHeaderlessConfirmedReply = false
    if (state.terminated || streamAbort.signal.aborted) return true
    const err = new Error("Server emitted x-opencode-scope after accepting a confirmed reply without a scope header")
    recordAndEmitError(state, err, safeFormatRunError(err), emit)
    if (state.preflightPending) {
      state.preflightFailed = true
      streamAbort.abort()
      return true
    }
    void beginAbort("reply_failed")
    return true
  }

  const applyObservedScopeHeader = (parsed: ParsedScopeHeader): boolean => {
    if (parsed.kind !== "absent") {
      markScopeHeaderSeen(state)
      if (failIfHeaderlessConfirmedReplyInvalidated()) {
        reconsider(false)
        return false
      }
    }
    const conflict = findFixedWorkspaceConflict(state, parsed)
    if (conflict !== undefined) {
      if (!state.terminated && !streamAbort.signal.aborted) {
        const err = new Error(conflict)
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        if (state.preflightPending) {
          state.preflightFailed = true
          streamAbort.abort()
        }
        if (!state.preflightPending) {
          state.streamClosed = true
          streamAbort.abort()
        }
        reconsider(false)
      }
      return false
    }
    recordParsedScopeFixedState(state, parsed)
    ensureFixedWorkspacePreflightRoute()
    return true
  }

  const observedHttpFetch = observeScopeHeadersFetch(
    input.httpFetch,
    (parsed) => {
      applyObservedScopeHeader(parsed)
    },
    streamAbort.signal,
  )
  // Move prefetches must not mutate scope state before validation at the FIFO queue head.
  const movePrefetchFetch = observeScopeHeadersFetch(input.httpFetch, () => {}, streamAbort.signal)

  let resolveLoop!: (decision: RunLoopDecision) => void
  const loopDone = new Promise<RunLoopDecision>((resolve) => {
    resolveLoop = resolve
  })
  let streamTask: Promise<void> | undefined

  const abortAllMovePrefetches = (): void => {
    if (state.activeMoveConfirm !== undefined) {
      state.activeMoveConfirm.abort.abort()
    }
    for (const handle of state.inFlightMovePrefetches) {
      if (handle.outcome === undefined) handle.abort.abort()
    }
  }

  const beginAbort = (reason: AbortReason): Promise<void> => {
    if (state.aborting || state.terminated) return state.abortTask ?? Promise.resolve()
    // Pre-submission reply failures fail preflight locally without aborting pre-existing session work
    if (reason === "reply_failed" && state.preflightPending) {
      state.preflightFailed = true
      streamAbort.abort()
      reconsider(false)
      return Promise.resolve()
    }
    state.aborting = true
    state.abortReason = reason
    isTeardownReady()
    if (state.ceilingTimer !== undefined) {
      clearTimeout(state.ceilingTimer)
      state.ceilingTimer = undefined
    }
    state.ceilingDeadlineMs = undefined
    if (state.httpSettleWaitTimer !== undefined) {
      clearTimeout(state.httpSettleWaitTimer)
      state.httpSettleWaitTimer = undefined
    }
    state.httpSettleDeadlineMs = undefined
    if (state.busyIdleMismatchTimer !== undefined) {
      clearTimeout(state.busyIdleMismatchTimer)
      state.busyIdleMismatchTimer = undefined
    }
    state.busyIdleMismatchDeadlineMs = undefined
    state.abortGraceTimer = setTimeout(() => {
      if (state.terminated) return
      state.abortGraceExpired = true
      reconsider(false)
    }, ABORT_GRACE_MS)

    state.abortTask = (async () => {
      const abortReq = new AbortController()
      try {
        const signal = AbortSignal.any([streamAbort.signal, AbortSignal.timeout(ABORT_POST_TIMEOUT_MS), abortReq.signal])
        const res = await input.client.session.abort(
          { sessionID: state.selectedSessionID },
          { signal, redirect: "manual", parseAs: "json", fetch: observedHttpFetch },
        )
        if (!state.terminated && !res.error && (res.response === undefined || res.response.ok) && res.data === true) {
          state.abortPostConfirmed = true
        }
      } catch {
      } finally {
        abortReq.abort()
        reconsider(false)
      }
    })()
    return state.abortTask
  }

  const wantCeilingIgnoringMove = (): boolean => isCeilingEligible(state)

  const wantHttpSettleWaitIgnoringMove = (): boolean =>
    state.requestAdmittedOnStream &&
    !state.aborting &&
    state.treeActive === 0 &&
    !state.httpSettled &&
    !state.httpFailed &&
    !state.httpSubmitFailed &&
    state.pendingReplyKeys.size === 0

  const wantBusyMismatchIgnoringMove = (): boolean => isBusyIdleMismatchEligible(state)

  const httpSettleWaitMs = input.httpSettleWaitMs ?? HTTP_SETTLE_WAIT_MS
  const busyIdleMismatchMs = input.busyIdleMismatchMs ?? BUSY_IDLE_MISMATCH_MS
  const replyTimeoutMs = input.replyTimeoutMs ?? REPLY_TIMEOUT_MS
  const replyTimeoutLabel = replyTimeoutMs % 1000 === 0 ? `${replyTimeoutMs / 1000}s` : `${replyTimeoutMs}ms`
  let teardownLatched = false
  let httpFailedHeadersAt: number | undefined
  let lastConfirmedMoveMs = 0
  let httpSettledAtMs = 0
  let repliesDrainedAtMs = 0
  const routeConfirmedSeqBySession = new Map<string, number>()

  type BatchMoveItem = {
    readonly item: Extract<QueuedMoveEvent, { readonly _tag: "event" }>
    readonly target: MoveConfirmTarget
  }

  const isZeroActivityFrameForWatchRoot = (envelope: GlobalEvent): boolean => {
    if (envelope.workspace !== undefined) return false
    if (!("properties" in envelope.payload)) return false
    if (envelope.payload.type !== SessionTreeActivityEvent.Activity.type) return false
    const decoded = decodeTreeActivity(envelope.payload.properties, { onExcessProperty: "error" })
    if (Option.isNone(decoded)) return false
    return decoded.value.rootID === state.watchRootID && decoded.value.active === 0
  }

  const queuedAdmissionAndZeroState = (): {
    readonly admitted: boolean
    readonly postAdmissionZero: boolean
    readonly effectiveTreeActive: number | undefined
  } => {
    let admitted = state.requestAdmittedOnStream
    let postAdmissionZero = admitted && state.treeActive === 0
    let effectiveTreeActive: number | undefined = admitted ? state.treeActive : undefined
    for (const item of state.moveConfirmQueue) {
      if (item._tag !== "event" || item.fromDrain) continue
      const env = item.envelope
      if (env.workspace !== undefined || !("properties" in env.payload)) continue
      if (env.payload.type !== SessionTreeActivityEvent.Activity.type) continue
      const decoded = decodeTreeActivity(env.payload.properties, { onExcessProperty: "error" })
      if (Option.isNone(decoded) || decoded.value.rootID !== state.watchRootID) continue
      if (
        !admitted &&
        decoded.value.sessionID === state.selectedSessionID &&
        decoded.value.messageID === state.requestMessageID &&
        decoded.value.active >= 1
      ) {
        admitted = true
        effectiveTreeActive = decoded.value.active
        continue
      }
      if (admitted) {
        effectiveTreeActive = decoded.value.active
        if (decoded.value.active === 0) {
          postAdmissionZero = true
        }
      }
    }
    return { admitted, postAdmissionZero, effectiveTreeActive }
  }

  const isHttpSubmitHold = (): boolean =>
    !teardownLatched &&
    !state.terminated &&
    !state.aborting &&
    state.httpSubmitFailed &&
    !state.httpFailed &&
    !queuedAdmissionAndZeroState().admitted

  const isTeardownReady = (): boolean => {
    if (teardownLatched || state.terminated || state.aborting) {
      teardownLatched = true
      abortAllMovePrefetches()
      if (state.activeMoveConfirm === undefined && state.replayingMoveConfirmations === 0) {
        state.moveConfirmQueue.length = 0
      }
      return true
    }
    if (state.httpFailed || state.httpSubmitFailed) {
      const queued = queuedAdmissionAndZeroState()
      if ((state.httpFailed && !queued.admitted) || queued.postAdmissionZero || state.httpGraceExpired) {
        teardownLatched = true
        abortAllMovePrefetches()
        if (state.activeMoveConfirm === undefined && state.replayingMoveConfirmations === 0) {
          state.moveConfirmQueue.length = 0
        }
        return true
      }
    }
    return false
  }

  const syncWatchdogDeadlines = (now: number, resetCeiling: boolean): void => {
    const effectiveNow = Math.max(now, repliesDrainedAtMs)
    const wantCeilingNoMove = wantCeilingIgnoringMove()
    if (resetCeiling || !wantCeilingNoMove) {
      state.ceilingDeadlineMs = undefined
    }
    if (wantCeilingNoMove && state.ceilingDeadlineMs === undefined) {
      const ceilingStart = Math.max(effectiveNow, lastConfirmedMoveMs, !state.selectedIdle ? httpSettledAtMs : 0)
      const cap = Math.ceil(Math.min(state.ceilingMs, Number.MAX_SAFE_INTEGER))
      state.ceilingDeadlineMs = ceilingStart + Math.min(cap, Math.max(0, Number.MAX_SAFE_INTEGER - ceilingStart))
    }

    const wantHttpNoMove = wantHttpSettleWaitIgnoringMove()
    if (!wantHttpNoMove) {
      state.httpSettleDeadlineMs = undefined
    }
    if (wantHttpNoMove && state.httpSettleDeadlineMs === undefined) {
      state.httpSettleDeadlineMs = effectiveNow + httpSettleWaitMs
    }

    const wantBusyNoMove = wantBusyMismatchIgnoringMove()
    if (!wantBusyNoMove) {
      state.busyIdleMismatchDeadlineMs = undefined
    }
    if (wantBusyNoMove && state.busyIdleMismatchDeadlineMs === undefined) {
      state.busyIdleMismatchDeadlineMs = Math.max(effectiveNow, httpSettledAtMs) + busyIdleMismatchMs
    }
  }

  const applyHttpSettled = (settledAtMs: number): void => {
    if (state.terminated || state.aborting || state.httpSettled) return
    state.httpSettled = true
    httpSettledAtMs = Math.max(httpSettledAtMs, settledAtMs)
    if (state.httpSettleWaitTimer !== undefined) {
      clearTimeout(state.httpSettleWaitTimer)
      state.httpSettleWaitTimer = undefined
    }
    state.httpSettleDeadlineMs = undefined
    reconsider(false, settledAtMs)
  }

  const fireOverdueWatchdog = (checkNow: number): boolean => {
    if (state.terminated || state.aborting) return true
    if (state.ceilingDeadlineMs !== undefined && checkNow >= state.ceilingDeadlineMs && wantCeilingIgnoringMove()) {
      state.ceilingDeadlineMs = undefined
      void beginAbort("ceiling")
      return true
    }
    if (
      state.httpSettleDeadlineMs !== undefined &&
      checkNow >= state.httpSettleDeadlineMs &&
      wantHttpSettleWaitIgnoringMove()
    ) {
      state.httpSettleDeadlineMs = undefined
      const err = new Error("Timed out waiting for primary HTTP response after tree became quiet")
      recordAndEmitError(state, err, safeFormatRunError(err), emit)
      state.httpSettleTimedOut = true
      reconsider(false)
      return true
    }
    if (
      state.busyIdleMismatchDeadlineMs !== undefined &&
      checkNow >= state.busyIdleMismatchDeadlineMs &&
      wantBusyMismatchIgnoringMove()
    ) {
      state.busyIdleMismatchDeadlineMs = undefined
      const err = new Error("Session remained busy after tree activity reached 0")
      recordAndEmitError(state, err, safeFormatRunError(err), emit)
      state.busyIdleMismatchTimedOut = true
      reconsider(false)
      return true
    }
    return false
  }

  // reconsider
  const reconsider = (resetCeiling: boolean, eventNowMs?: number): void => {
    failIfHeaderlessConfirmedReplyInvalidated()
    isTeardownReady()
    if (state.terminated) return
    const snap = snapshotRunLoopInput(state)
    const queuedState =
      !snap.requestAdmittedOnStream &&
      (snap.httpFailed || snap.aborting) &&
      (state.activeMoveConfirm !== undefined || state.replayingMoveConfirmations > 0)
        ? queuedAdmissionAndZeroState()
        : undefined
    const effectiveInput =
      queuedState !== undefined && queuedState.admitted
        ? {
            ...snap,
            requestAdmittedOnStream: true,
            treeActive: queuedState.postAdmissionZero ? 0 : queuedState.effectiveTreeActive,
          }
        : snap
    const decision = evaluateRunLoop(effectiveInput)
    if (decision !== "continue") {
      state.terminated = true
      state.decision = decision
      resolveLoop(decision)
      return
    }

    if (state.httpFailed && !state.aborting && !state.httpGraceExpired && state.httpGraceTimer === undefined) {
      if (queuedAdmissionAndZeroState().admitted) {
        const elapsed = httpFailedHeadersAt !== undefined ? Math.max(0, performance.now() - httpFailedHeadersAt) : 0
        const remaining = Math.max(0, HTTP_GRACE_MS - elapsed)
        if (remaining === 0) {
          state.httpGraceExpired = true
          isTeardownReady()
          reconsider(false)
          return
        }
        state.httpGraceTimer = setTimeout(() => {
          if (state.terminated) return
          state.httpGraceTimer = undefined
          state.httpGraceExpired = true
          isTeardownReady()
          reconsider(false)
        }, Math.ceil(remaining))
      }
    }

    const wallNow = performance.now()
    syncWatchdogDeadlines(eventNowMs ?? wallNow, resetCeiling)

    const wantCeiling = shouldArmCeiling(state)
    if (!wantCeiling || resetCeiling) {
      if (state.ceilingTimer !== undefined) {
        clearTimeout(state.ceilingTimer)
        state.ceilingTimer = undefined
      }
    }
    if (wantCeiling && state.ceilingTimer === undefined) {
      const remaining = Math.max(0, (state.ceilingDeadlineMs ?? wallNow) - wallNow)
      if (remaining <= 0) {
        state.ceilingDeadlineMs = undefined
        void beginAbort("ceiling")
        return
      }
      armCeilingTimer(
        state,
        () => shouldArmCeiling(state),
        () => {
          state.ceilingDeadlineMs = undefined
          void beginAbort("ceiling")
        },
        MAX_TIMER_DELAY_MS,
        () => performance.now(),
        remaining,
      )
    }

    const wantHttpSettleWait =
      wantHttpSettleWaitIgnoringMove() && state.activeMoveConfirm === undefined && state.replayingMoveConfirmations === 0
    if (!wantHttpSettleWait && state.httpSettleWaitTimer !== undefined) {
      clearTimeout(state.httpSettleWaitTimer)
      state.httpSettleWaitTimer = undefined
    }
    if (wantHttpSettleWait && state.httpSettleWaitTimer === undefined) {
      const remaining = Math.max(0, (state.httpSettleDeadlineMs ?? wallNow) - wallNow)
      if (remaining <= 0) {
        state.httpSettleDeadlineMs = undefined
        const err = new Error("Timed out waiting for primary HTTP response after tree became quiet")
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        state.httpSettleTimedOut = true
        reconsider(false)
        return
      }
      state.httpSettleWaitTimer = setTimeout(() => {
        if (state.terminated) return
        state.httpSettleWaitTimer = undefined
        state.httpSettleDeadlineMs = undefined
        const err = new Error("Timed out waiting for primary HTTP response after tree became quiet")
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        state.httpSettleTimedOut = true
        reconsider(false)
      }, Math.ceil(remaining))
    }

    const wantBusyMismatch = shouldArmBusyIdleMismatch(state)
    if (!wantBusyMismatch && state.busyIdleMismatchTimer !== undefined) {
      clearTimeout(state.busyIdleMismatchTimer)
      state.busyIdleMismatchTimer = undefined
    }
    if (wantBusyMismatch && state.busyIdleMismatchTimer === undefined) {
      const remaining = Math.max(0, (state.busyIdleMismatchDeadlineMs ?? wallNow) - wallNow)
      if (remaining <= 0) {
        state.busyIdleMismatchDeadlineMs = undefined
        const err = new Error("Session remained busy after tree activity reached 0")
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        state.busyIdleMismatchTimedOut = true
        reconsider(false)
        return
      }
      state.busyIdleMismatchTimer = setTimeout(() => {
        if (state.terminated) return
        state.busyIdleMismatchTimer = undefined
        state.busyIdleMismatchDeadlineMs = undefined
        const err = new Error("Session remained busy after tree activity reached 0")
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        state.busyIdleMismatchTimedOut = true
        reconsider(false)
      }, Math.ceil(remaining))
    }
  }

  // replyPermission
  const replyPermission = (
    permission: PermissionRequest,
    route: RouteKey | undefined,
    effectiveScope: string | undefined,
    fromLiveEvent: boolean,
    explicitWorkspace?: string,
  ): Promise<void> => {
    const lexicalScope = replyScopeKey(route)
    const rk = route !== undefined ? routeCacheKey(route) : undefined
    const cachedScope = rk !== undefined ? state.resolvedRouteScopes.get(rk) : undefined
    const wasAliasRoute = rk !== undefined && state.aliasRouteKeys.has(rk)
    const needsFreshProbe =
      fromLiveEvent &&
      effectiveScope === undefined &&
      state.serverFixedWorkspace === undefined &&
      route?.workspace === undefined &&
      ((cachedScope !== undefined && cachedScope !== lexicalScope) || wasAliasRoute)
    let resolvedScope = needsFreshProbe ? lexicalScope : (effectiveScope ?? resolveEffectiveScope(state, route))
    let transportRoute = needsFreshProbe ? route : transportRouteForReply(route, resolvedScope)
    const initialHandledKey = replyHandledKey(permission.id, resolvedScope)
    const initialNotFoundKey = replyNotFoundKey(permission.id, permission.sessionID, resolvedScope)

    if (isTeardownReady() || streamAbort.signal.aborted || !state.authorizedSessions.has(permission.sessionID)) {
      return Promise.resolve()
    }
    if (!needsFreshProbe && state.serverFixedWorkspace === undefined && state.sawNonFixedScopeHeader) {
      const preMismatch = findNonFixedWorkspaceScopeMismatch(
        { kind: "valid", scope: resolvedScope },
        explicitWorkspace,
        transportRoute?.workspace,
      )
      if (preMismatch !== undefined) {
        if (!state.terminated && !streamAbort.signal.aborted && !isTeardownReady()) {
          const err = new Error(`Permission ${permission.id} reply ${preMismatch}`)
          recordAndEmitError(state, err, safeFormatRunError(err), emit)
          void beginAbort("reply_failed")
          reconsider(false)
        }
        return Promise.resolve()
      }
    }
    if (
      !needsFreshProbe &&
      (state.handledPermissions.get(initialHandledKey)?.has(permission.sessionID) === true ||
        state.notFoundPermissionRoutes.has(initialNotFoundKey) ||
        [...state.inFlightPermissions].some(
          (e) =>
            !e.provisional &&
            e.id === permission.id &&
            e.sessionID === permission.sessionID &&
            e.scope === resolvedScope,
        ))
    ) {
      if (
        explicitWorkspace !== undefined &&
        state.serverFixedWorkspace === undefined &&
        !state.sawNonFixedScopeHeader &&
        state.preFixedExplicitWorkspaces !== undefined
      ) {
        state.preFixedExplicitWorkspaces.add(explicitWorkspace)
      }
      return Promise.resolve()
    }

    const patternsText = Array.isArray(permission.patterns) ? permission.patterns.join(", ") : ""
    const pendingKey = JSON.stringify(["permission", ++state.nextReplySeq, permission.id, resolvedScope])
    const workspaceConfirmed =
      transportRoute?.workspace !== undefined && state.confirmedWorkspaces.has(transportRoute.workspace)
    const inFlightEntry: InFlightReply = {
      id: permission.id,
      sessionID: permission.sessionID,
      routeKey: transportRoute !== undefined ? routeCacheKey(transportRoute) : undefined,
      transportWorkspace: transportRoute?.workspace,
      explicitWorkspace,
      scope: resolvedScope,
      provisional: needsFreshProbe,
      scopeConfirmed:
        !needsFreshProbe &&
        (effectiveScope !== undefined ||
          cachedScope !== undefined ||
          workspaceConfirmed ||
          state.serverFixedWorkspace !== undefined),
    }
    state.inFlightPermissions.add(inFlightEntry)
    state.pendingReplyKeys.add(pendingKey)
    reconsider(false)

    const reply: "once" | "reject" = input.auto ? "once" : "reject"
    if (!input.auto) {
      UI.println(
        UI.Style.TEXT_WARNING_BOLD + "!",
        UI.Style.TEXT_NORMAL +
          `permission requested: ${permission.permission} (${patternsText}); auto-rejecting`,
      )
    }

    const replyAbort = new AbortController()
    const task = new Promise<void>((resolve) => {
      let settled = false
      let replyTimer: ReturnType<typeof setTimeout> | undefined
      const onStreamAbort = () => finish({ _tag: "aborted" })

      const finish = (outcome: ReplyOutcome) => {
        if (settled) return
        settled = true
        if (replyTimer !== undefined) {
          clearTimeout(replyTimer)
          replyTimer = undefined
        }
        streamAbort.signal.removeEventListener("abort", onStreamAbort)
        replyAbort.abort()
        state.inFlightPermissions.delete(inFlightEntry)
        state.pendingReplyKeys.delete(pendingKey)
        if (state.pendingReplyKeys.size === 0) {
          repliesDrainedAtMs = Math.max(repliesDrainedAtMs, performance.now())
        }

        if (outcome._tag === "timeout") {
          if (!state.terminated && !streamAbort.signal.aborted && !isTeardownReady()) {
            const err = new Error(`Timed out replying to permission after ${replyTimeoutLabel}`)
            recordAndEmitError(state, err, safeFormatRunError(err), emit)
            void beginAbort("reply_failed")
          }
        }
        if (outcome._tag === "resolved") {
          const learnedScope = learnServerScope(state, transportRoute, outcome.res.response?.headers)
          if (state.preflightPending && learnedScope !== undefined) {
            state.observedPreflightScopes.add(learnedScope)
            const concrete = concreteRouteFromScope(learnedScope, transportRoute?.directory)
            if (concrete !== undefined) recordPreflightRoute(state, concrete)
            if (learnedScope !== outcome.intendedScope) state.preflightRouteVersion += 1
          }
          const okReply =
            !outcome.res.error &&
            (outcome.res.response === undefined || outcome.res.response.ok) &&
            outcome.res.data === true
          const finalScope = learnedScope ?? (inFlightEntry.scopeConfirmed ? inFlightEntry.scope : outcome.intendedScope)
          const isUnconfirmedHeaderless =
            learnedScope === undefined &&
            !inFlightEntry.scopeConfirmed &&
            !inFlightEntry.provisional &&
            state.serverFixedWorkspace === undefined &&
            !state.sawNonFixedScopeHeader
          if (okReply) {
            addHandledOwner(state.handledPermissions, replyHandledKey(permission.id, finalScope), permission.sessionID)
            if (isUnconfirmedHeaderless) {
              state.unconfirmedHandledPermissions.set(JSON.stringify([permission.id, permission.sessionID]), {
                id: permission.id,
                sessionID: permission.sessionID,
                ...(explicitWorkspace !== undefined ? { explicitWorkspace } : {}),
              })
            }
          }
          const notFoundReply = !okReply && isExpectedNotFound(outcome.res.response)
          if (notFoundReply) {
            const finalNotFoundKey = replyNotFoundKey(permission.id, permission.sessionID, finalScope)
            if (!state.notFoundPermissionRoutes.has(finalNotFoundKey)) {
              state.notFoundPermissionRoutes.add(finalNotFoundKey)
              state.preflightRouteVersion += 1
            }
            if (isUnconfirmedHeaderless && state.preflightPending) {
              state.unconfirmedNotFoundPermissions.set(JSON.stringify([permission.id, permission.sessionID]), {
                id: permission.id,
                sessionID: permission.sessionID,
                ...(explicitWorkspace !== undefined ? { explicitWorkspace } : {}),
              })
            }
          }
          if (!okReply && !notFoundReply && !state.terminated && !streamAbort.signal.aborted && !isTeardownReady()) {
            const err =
              outcome.res.error === undefined && (outcome.res.response === undefined || outcome.res.response.ok)
                ? new Error(`Permission ${permission.id} reply was not acknowledged by server`)
                : extractSdkError(outcome.res.error, outcome.res.response)
            recordAndEmitError(state, err, safeFormatRunError(err), emit)
            void beginAbort("reply_failed")
          }
        }
        if (outcome._tag === "rejected") {
          if (!state.terminated && !streamAbort.signal.aborted && !isTeardownReady()) {
            const err = extractSdkError(outcome.err, undefined)
            recordAndEmitError(state, err, safeFormatRunError(err), emit)
            void beginAbort("reply_failed")
          }
        }

        reconsider(false)
        resolve()
      }

      streamAbort.signal.addEventListener("abort", onStreamAbort, { once: true })
      if (streamAbort.signal.aborted) {
        finish({ _tag: "aborted" })
        return
      }
      replyTimer = setTimeout(() => {
        if (settled) return
        if (isTeardownReady()) {
          finish({ _tag: "aborted" })
          return
        }
        finish({ _tag: "timeout" })
      }, replyTimeoutMs)

      const combinedSignal = AbortSignal.any([streamAbort.signal, replyAbort.signal])
      void (async () => {
        try {
          if (needsFreshProbe) {
            const probeAbort = new AbortController()
            const probeSignal = AbortSignal.any([combinedSignal, probeAbort.signal])
            let probeRes: Awaited<ReturnType<typeof input.client.permission.list>>
            try {
              probeRes = await input.client.permission.list(
                { directory: route?.directory, workspace: undefined },
                { signal: probeSignal, redirect: "manual", parseAs: "json", fetch: observedHttpFetch },
              )
            } finally {
              probeAbort.abort()
            }
            if (settled || isTeardownReady()) {
              finish({ _tag: "aborted" })
              return
            }
            const probeData: unknown = probeRes.data
            const probeErr = "error" in probeRes ? probeRes.error : undefined
            if (
              probeRes.response !== undefined &&
              probeRes.response.ok &&
              !applyObservedScopeHeader(parseScopeHeader(probeRes.response.headers))
            ) {
              finish({ _tag: "aborted" })
              return
            }
            const freshScope =
              probeRes.response !== undefined && probeRes.response.ok
                ? learnServerScope(state, route, probeRes.response.headers)
                : undefined
            if (
              probeErr !== undefined ||
              probeRes.response === undefined ||
              !probeRes.response.ok ||
              !isValidPendingList(probeData) ||
              freshScope === undefined
            ) {
              finish({
                _tag: "rejected",
                err: extractSdkError(
                  probeErr ?? new Error("Missing or invalid x-opencode-scope on fresh alias probe"),
                  probeRes.response,
                ),
              })
              return
            }
            resolvedScope = freshScope
            transportRoute = transportRouteForReply(route, freshScope)
            const freshHandledKey = replyHandledKey(permission.id, freshScope)
            const matches = probeData.filter((item) => item.id === permission.id)

            if (matches.some((item) => item.sessionID !== permission.sessionID)) {
              finish({
                _tag: "rejected",
                err: new Error("Probed scope holds a different session for permission ID"),
              })
              return
            }
            const otherSessionInFlight = [...state.inFlightPermissions].some(
              (e) =>
                e !== inFlightEntry &&
                !e.provisional &&
                e.id === permission.id &&
                e.scope === freshScope &&
                e.sessionID !== permission.sessionID,
            )
            const handledOwners = state.handledPermissions.get(freshHandledKey)
            const hasOtherHandledOwner =
              handledOwners !== undefined && [...handledOwners].some((sid) => sid !== permission.sessionID)
            if (otherSessionInFlight || hasOtherHandledOwner) {
              finish({
                _tag: "rejected",
                err: new Error("Probed scope already tracks a different session for permission ID"),
              })
              return
            }
            const sameSessionInFlight = [...state.inFlightPermissions].some(
              (e) =>
                e !== inFlightEntry &&
                !e.provisional &&
                e.id === permission.id &&
                e.scope === freshScope &&
                e.sessionID === permission.sessionID,
            )
            if (
              matches.some((item) => item.sessionID === permission.sessionID) &&
              state.notFoundPermissionRoutes.has(replyNotFoundKey(permission.id, permission.sessionID, freshScope))
            ) {
              finish({
                _tag: "rejected",
                err: new Error("Permission returned 404 previously but remains pending in probed scope"),
              })
              return
            }
            if (
              sameSessionInFlight ||
              handledOwners?.has(permission.sessionID) === true ||
              state.notFoundPermissionRoutes.has(replyNotFoundKey(permission.id, permission.sessionID, freshScope))
            ) {
              finish({ _tag: "deduped" })
              return
            }
            if (freshScope !== lexicalScope && !matches.some((item) => item.sessionID === permission.sessionID)) {
              finish({
                _tag: "rejected",
                err: new Error("Probed alias scope does not contain pending permission for session"),
              })
              return
            }
            inFlightEntry.scope = freshScope
            inFlightEntry.routeKey = transportRoute !== undefined ? routeCacheKey(transportRoute) : undefined
            inFlightEntry.transportWorkspace = transportRoute?.workspace
            inFlightEntry.provisional = false
            inFlightEntry.scopeConfirmed = true
          }

          if (settled || isTeardownReady()) {
            finish({ _tag: "aborted" })
            return
          }
          const intendedScope = resolvedScope
          const expectedHeader = encodeExpectedScopeHeader(intendedScope)
          const res = await input.client.permission.reply(
            {
              requestID: permission.id,
              directory: transportRoute?.directory,
              workspace: transportRoute?.workspace,
              reply,
            },
            {
              signal: combinedSignal,
              redirect: "manual",
              parseAs: "json",
              fetch: observedHttpFetch,
              ...(expectedHeader !== undefined ? { headers: { [EXPECTED_SCOPE_HEADER]: expectedHeader } } : {}),
            },
          )
          if (settled || isTeardownReady()) {
            finish({ _tag: "aborted" })
            return
          }
          const okReply = !res.error && (res.response === undefined || res.response.ok) && res.data === true
          const workspaceConfirmedNow =
            transportRoute?.workspace !== undefined && state.confirmedWorkspaces.has(transportRoute.workspace)
          const confirmedWorkspaceScope =
            workspaceConfirmedNow && transportRoute?.workspace !== undefined
              ? JSON.stringify(["ws", transportRoute.workspace])
              : undefined
          // Confirmed transport workspace takes strict precedence over any stale cached in-flight scope.
          const promotedScopeBeforeReply = confirmedWorkspaceScope ?? inFlightEntry.scope
          const scopeConfirmedBeforeReply = inFlightEntry.scopeConfirmed || workspaceConfirmedNow
          if (confirmedWorkspaceScope !== undefined) {
            inFlightEntry.scope = confirmedWorkspaceScope
            inFlightEntry.scopeConfirmed = true
          }
          const parsedReplyHeader = parseScopeHeader(res.response?.headers)
          if (!applyObservedScopeHeader(parsedReplyHeader)) {
            finish({ _tag: "aborted" })
            return
          }
          const nonFixedMismatch = findNonFixedWorkspaceScopeMismatch(
            parsedReplyHeader,
            explicitWorkspace ?? inFlightEntry.explicitWorkspace,
            transportRoute?.workspace,
          )
          if (nonFixedMismatch !== undefined) {
            markScopeHeaderSeen(state)
            recordParsedScopeFixedState(state, parsedReplyHeader)
            finish({
              _tag: "rejected",
              err: new Error(`Permission ${permission.id} reply ${nonFixedMismatch}`),
            })
            return
          }
          const replyHeaderScope = learnServerScope(state, transportRoute, res.response?.headers)
          const fixedConflict =
            inFlightEntry.conflictingFixedWorkspace ??
            (explicitWorkspace !== undefined &&
            state.serverFixedWorkspace !== undefined &&
            state.serverFixedWorkspace !== explicitWorkspace
              ? state.serverFixedWorkspace
              : undefined)
          if (fixedConflict !== undefined) {
            finish({
              _tag: "rejected",
              err: new Error(
                `Permission ${permission.id} targeting workspace ${explicitWorkspace ?? inFlightEntry.explicitWorkspace} cannot be resolved by fixed workspace ${fixedConflict}`,
              ),
            })
            return
          }
          if (
            okReply &&
            scopeConfirmedBeforeReply &&
            replyHeaderScope !== undefined &&
            replyHeaderScope !== promotedScopeBeforeReply
          ) {
            finish({
              _tag: "rejected",
              err: new Error(
                `Permission ${permission.id} reply resolved to scope ${replyHeaderScope} instead of confirmed scope ${promotedScopeBeforeReply}`,
              ),
            })
            return
          }
          if (
            okReply &&
            state.sawAnyScopeHeader &&
            replyHeaderScope === undefined
          ) {
            finish({
              _tag: "rejected",
              err: new Error(
                `Permission ${permission.id} reply returned without valid scope header for ${promotedScopeBeforeReply}`,
              ),
            })
            return
          }
          if (
            okReply &&
            replyHeaderScope === undefined &&
            !state.sawAnyScopeHeader &&
            (!state.preflightPending || scopeConfirmedBeforeReply)
          ) {
            acceptedHeaderlessConfirmedReply = true
          }
          if (
            (okReply || isExpectedNotFound(res.response)) &&
            promotedScopeBeforeReply !== intendedScope &&
            replyHeaderScope !== undefined &&
            replyHeaderScope !== promotedScopeBeforeReply
          ) {
            finish({
              _tag: "rejected",
              err: new Error(
                `Permission ${permission.id} reply resolved to scope ${replyHeaderScope} diverging from promoted scope ${promotedScopeBeforeReply}`,
              ),
            })
            return
          }
          if (!okReply && isExpectedNotFound(res.response)) {
            if (replyHeaderScope !== undefined && replyHeaderScope !== intendedScope) {
              finish({
                _tag: "rejected",
                err: new Error(
                  `Permission ${permission.id} reply returned 404 from scope ${replyHeaderScope} instead of ${intendedScope}`,
                ),
              })
              return
            }
            if (state.sawAnyScopeHeader && replyHeaderScope === undefined) {
              finish({
                _tag: "rejected",
                err: new Error(`Permission ${permission.id} reply returned 404 without scope header for ${intendedScope}`),
              })
              return
            }
            if (
              replyHeaderScope === undefined &&
              !state.sawAnyScopeHeader &&
              (!state.preflightPending || scopeConfirmedBeforeReply)
            ) {
              acceptedHeaderlessConfirmedReply = true
            }
            if (!state.preflightPending) {
              const verifyRes = await input.client.permission.list(
                { directory: transportRoute?.directory, workspace: transportRoute?.workspace },
                {
                  signal: combinedSignal,
                  redirect: "manual",
                  parseAs: "json",
                  fetch: observedHttpFetch,
                  ...(expectedHeader !== undefined ? { headers: { [EXPECTED_SCOPE_HEADER]: expectedHeader } } : {}),
                },
              )
              if (settled || isTeardownReady()) {
                finish({ _tag: "aborted" })
                return
              }
              const verifyErr = "error" in verifyRes ? verifyRes.error : undefined
              if (
                verifyErr !== undefined ||
                (verifyRes.response !== undefined && !verifyRes.response.ok) ||
                !isValidPendingList(verifyRes.data)
              ) {
                finish({
                  _tag: "rejected",
                  err: extractSdkError(verifyErr ?? res.error, verifyRes.response ?? res.response),
                })
                return
              }
              const promotedScopeBeforeVerify = inFlightEntry.scope
              const scopeConfirmedBeforeVerify = inFlightEntry.scopeConfirmed
              const parsedVerifyHeader = parseScopeHeader(verifyRes.response?.headers)
              if (!applyObservedScopeHeader(parsedVerifyHeader)) {
                finish({ _tag: "aborted" })
                return
              }
              const verifyNonFixedMismatch = findNonFixedWorkspaceScopeMismatch(
                parsedVerifyHeader,
                explicitWorkspace ?? inFlightEntry.explicitWorkspace,
                transportRoute?.workspace,
              )
              if (verifyNonFixedMismatch !== undefined) {
                markScopeHeaderSeen(state)
                recordParsedScopeFixedState(state, parsedVerifyHeader)
                finish({
                  _tag: "rejected",
                  err: new Error(`Permission ${permission.id} 404 verification ${verifyNonFixedMismatch}`),
                })
                return
              }
              const verifyHeaderScope = learnServerScope(state, transportRoute, verifyRes.response?.headers)
              if (
                (verifyHeaderScope !== undefined && verifyHeaderScope !== intendedScope) ||
                (state.sawAnyScopeHeader && verifyHeaderScope === undefined)
              ) {
                finish({
                  _tag: "rejected",
                  err: new Error(
                    `Permission ${permission.id} 404 verification resolved to scope ${verifyHeaderScope ?? "missing"} instead of ${intendedScope}`,
                  ),
                })
                return
              }
              const confirmedScope =
                scopeConfirmedBeforeVerify && promotedScopeBeforeVerify !== intendedScope
                  ? promotedScopeBeforeVerify
                  : inFlightEntry.scopeConfirmed && inFlightEntry.scope !== intendedScope
                    ? inFlightEntry.scope
                    : undefined
              if (confirmedScope !== undefined) {
                finish({
                  _tag: "rejected",
                  err: new Error(
                    `Permission ${permission.id} 404 verification scope ${intendedScope} diverged from confirmed scope ${confirmedScope}`,
                  ),
                })
                return
              }
              if (verifyRes.data.some((item) => item.id === permission.id && item.sessionID === permission.sessionID)) {
                finish({
                  _tag: "rejected",
                  err: new Error(`Permission ${permission.id} returned 404 on reply but remains pending in scope ${intendedScope}`),
                })
                return
              }
            }
          }
          finish({ _tag: "resolved", res, intendedScope })
        } catch (err) {
          if (settled) return
          if (isTeardownReady()) {
            finish({ _tag: "aborted" })
            return
          }
          finish({ _tag: "rejected", err })
        }
      })()
    })

    state.pendingReplyTasks.add(task)
    void task.finally(() => {
      state.pendingReplyTasks.delete(task)
    })
    return task
  }

  // replyQuestion
  const replyQuestion = (
    question: QuestionRequest,
    route: RouteKey | undefined,
    effectiveScope: string | undefined,
    fromLiveEvent: boolean,
    explicitWorkspace?: string,
  ): Promise<void> => {
    const lexicalScope = replyScopeKey(route)
    const rk = route !== undefined ? routeCacheKey(route) : undefined
    const cachedScope = rk !== undefined ? state.resolvedRouteScopes.get(rk) : undefined
    const wasAliasRoute = rk !== undefined && state.aliasRouteKeys.has(rk)
    const needsFreshProbe =
      fromLiveEvent &&
      effectiveScope === undefined &&
      state.serverFixedWorkspace === undefined &&
      route?.workspace === undefined &&
      ((cachedScope !== undefined && cachedScope !== lexicalScope) || wasAliasRoute)
    let resolvedScope = needsFreshProbe ? lexicalScope : (effectiveScope ?? resolveEffectiveScope(state, route))
    let transportRoute = needsFreshProbe ? route : transportRouteForReply(route, resolvedScope)
    const initialHandledKey = replyHandledKey(question.id, resolvedScope)
    const initialNotFoundKey = replyNotFoundKey(question.id, question.sessionID, resolvedScope)

    if (isTeardownReady() || streamAbort.signal.aborted || !state.authorizedSessions.has(question.sessionID)) {
      return Promise.resolve()
    }
    if (!needsFreshProbe && state.serverFixedWorkspace === undefined && state.sawNonFixedScopeHeader) {
      const preMismatch = findNonFixedWorkspaceScopeMismatch(
        { kind: "valid", scope: resolvedScope },
        explicitWorkspace,
        transportRoute?.workspace,
      )
      if (preMismatch !== undefined) {
        if (!state.terminated && !streamAbort.signal.aborted && !isTeardownReady()) {
          const err = new Error(`Question ${question.id} rejection ${preMismatch}`)
          recordAndEmitError(state, err, safeFormatRunError(err), emit)
          void beginAbort("reply_failed")
          reconsider(false)
        }
        return Promise.resolve()
      }
    }
    if (
      !needsFreshProbe &&
      (state.handledQuestions.get(initialHandledKey)?.has(question.sessionID) === true ||
        state.notFoundQuestionRoutes.has(initialNotFoundKey) ||
        [...state.inFlightQuestions].some(
          (e) =>
            !e.provisional &&
            e.id === question.id &&
            e.sessionID === question.sessionID &&
            e.scope === resolvedScope,
        ))
    ) {
      if (
        explicitWorkspace !== undefined &&
        state.serverFixedWorkspace === undefined &&
        !state.sawNonFixedScopeHeader &&
        state.preFixedExplicitWorkspaces !== undefined
      ) {
        state.preFixedExplicitWorkspaces.add(explicitWorkspace)
      }
      return Promise.resolve()
    }

    const pendingKey = JSON.stringify(["question", ++state.nextReplySeq, question.id, resolvedScope])
    const workspaceConfirmed =
      transportRoute?.workspace !== undefined && state.confirmedWorkspaces.has(transportRoute.workspace)
    const inFlightEntry: InFlightReply = {
      id: question.id,
      sessionID: question.sessionID,
      routeKey: transportRoute !== undefined ? routeCacheKey(transportRoute) : undefined,
      transportWorkspace: transportRoute?.workspace,
      explicitWorkspace,
      scope: resolvedScope,
      provisional: needsFreshProbe,
      scopeConfirmed:
        !needsFreshProbe &&
        (effectiveScope !== undefined ||
          cachedScope !== undefined ||
          workspaceConfirmed ||
          state.serverFixedWorkspace !== undefined),
    }
    state.inFlightQuestions.add(inFlightEntry)
    state.pendingReplyKeys.add(pendingKey)
    reconsider(false)

    const replyAbort = new AbortController()
    const task = new Promise<void>((resolve) => {
      let settled = false
      let replyTimer: ReturnType<typeof setTimeout> | undefined
      const onStreamAbort = () => finish({ _tag: "aborted" })

      const finish = (outcome: ReplyOutcome) => {
        if (settled) return
        settled = true
        if (replyTimer !== undefined) {
          clearTimeout(replyTimer)
          replyTimer = undefined
        }
        streamAbort.signal.removeEventListener("abort", onStreamAbort)
        replyAbort.abort()
        state.inFlightQuestions.delete(inFlightEntry)
        state.pendingReplyKeys.delete(pendingKey)
        if (state.pendingReplyKeys.size === 0) {
          repliesDrainedAtMs = Math.max(repliesDrainedAtMs, performance.now())
        }

        if (outcome._tag === "timeout") {
          if (!state.terminated && !streamAbort.signal.aborted && !isTeardownReady()) {
            const err = new Error(`Timed out rejecting question after ${replyTimeoutLabel}`)
            recordAndEmitError(state, err, safeFormatRunError(err), emit)
            void beginAbort("reply_failed")
          }
        }
        if (outcome._tag === "resolved") {
          const learnedScope = learnServerScope(state, transportRoute, outcome.res.response?.headers)
          if (state.preflightPending && learnedScope !== undefined) {
            state.observedPreflightScopes.add(learnedScope)
            const concrete = concreteRouteFromScope(learnedScope, transportRoute?.directory)
            if (concrete !== undefined) recordPreflightRoute(state, concrete)
            if (learnedScope !== outcome.intendedScope) state.preflightRouteVersion += 1
          }
          const okReply =
            !outcome.res.error &&
            (outcome.res.response === undefined || outcome.res.response.ok) &&
            outcome.res.data === true
          const finalScope = learnedScope ?? (inFlightEntry.scopeConfirmed ? inFlightEntry.scope : outcome.intendedScope)
          const isUnconfirmedHeaderless =
            learnedScope === undefined &&
            !inFlightEntry.scopeConfirmed &&
            !inFlightEntry.provisional &&
            state.serverFixedWorkspace === undefined &&
            !state.sawNonFixedScopeHeader
          if (okReply) {
            addHandledOwner(state.handledQuestions, replyHandledKey(question.id, finalScope), question.sessionID)
            if (isUnconfirmedHeaderless) {
              state.unconfirmedHandledQuestions.set(JSON.stringify([question.id, question.sessionID]), {
                id: question.id,
                sessionID: question.sessionID,
                ...(explicitWorkspace !== undefined ? { explicitWorkspace } : {}),
              })
            }
          }
          const notFoundReply = !okReply && isExpectedNotFound(outcome.res.response)
          if (notFoundReply) {
            const finalNotFoundKey = replyNotFoundKey(question.id, question.sessionID, finalScope)
            if (!state.notFoundQuestionRoutes.has(finalNotFoundKey)) {
              state.notFoundQuestionRoutes.add(finalNotFoundKey)
              state.preflightRouteVersion += 1
            }
            if (isUnconfirmedHeaderless && state.preflightPending) {
              state.unconfirmedNotFoundQuestions.set(JSON.stringify([question.id, question.sessionID]), {
                id: question.id,
                sessionID: question.sessionID,
                ...(explicitWorkspace !== undefined ? { explicitWorkspace } : {}),
              })
            }
          }
          if (!okReply && !notFoundReply && !state.terminated && !streamAbort.signal.aborted && !isTeardownReady()) {
            const err =
              outcome.res.error === undefined && (outcome.res.response === undefined || outcome.res.response.ok)
                ? new Error(`Question ${question.id} rejection was not acknowledged by server`)
                : extractSdkError(outcome.res.error, outcome.res.response)
            recordAndEmitError(state, err, safeFormatRunError(err), emit)
            void beginAbort("reply_failed")
          }
        }
        if (outcome._tag === "rejected") {
          if (!state.terminated && !streamAbort.signal.aborted && !isTeardownReady()) {
            const err = extractSdkError(outcome.err, undefined)
            recordAndEmitError(state, err, safeFormatRunError(err), emit)
            void beginAbort("reply_failed")
          }
        }

        reconsider(false)
        resolve()
      }

      streamAbort.signal.addEventListener("abort", onStreamAbort, { once: true })
      if (streamAbort.signal.aborted) {
        finish({ _tag: "aborted" })
        return
      }
      replyTimer = setTimeout(() => {
        if (settled) return
        if (isTeardownReady()) {
          finish({ _tag: "aborted" })
          return
        }
        finish({ _tag: "timeout" })
      }, replyTimeoutMs)

      const combinedSignal = AbortSignal.any([streamAbort.signal, replyAbort.signal])
      void (async () => {
        try {
          if (needsFreshProbe) {
            const probeAbort = new AbortController()
            const probeSignal = AbortSignal.any([combinedSignal, probeAbort.signal])
            let probeRes: Awaited<ReturnType<typeof input.client.question.list>>
            try {
              probeRes = await input.client.question.list(
                { directory: route?.directory, workspace: undefined },
                { signal: probeSignal, redirect: "manual", parseAs: "json", fetch: observedHttpFetch },
              )
            } finally {
              probeAbort.abort()
            }
            if (settled || isTeardownReady()) {
              finish({ _tag: "aborted" })
              return
            }
            const probeData: unknown = probeRes.data
            const probeErr = "error" in probeRes ? probeRes.error : undefined
            if (
              probeRes.response !== undefined &&
              probeRes.response.ok &&
              !applyObservedScopeHeader(parseScopeHeader(probeRes.response.headers))
            ) {
              finish({ _tag: "aborted" })
              return
            }
            const freshScope =
              probeRes.response !== undefined && probeRes.response.ok
                ? learnServerScope(state, route, probeRes.response.headers)
                : undefined
            if (
              probeErr !== undefined ||
              probeRes.response === undefined ||
              !probeRes.response.ok ||
              !isValidPendingList(probeData) ||
              freshScope === undefined
            ) {
              finish({
                _tag: "rejected",
                err: extractSdkError(
                  probeErr ?? new Error("Missing or invalid x-opencode-scope on fresh alias probe"),
                  probeRes.response,
                ),
              })
              return
            }
            resolvedScope = freshScope
            transportRoute = transportRouteForReply(route, freshScope)
            const freshHandledKey = replyHandledKey(question.id, freshScope)
            const matches = probeData.filter((item) => item.id === question.id)

            if (matches.some((item) => item.sessionID !== question.sessionID)) {
              finish({
                _tag: "rejected",
                err: new Error("Probed scope holds a different session for question ID"),
              })
              return
            }
            const otherSessionInFlight = [...state.inFlightQuestions].some(
              (e) =>
                e !== inFlightEntry &&
                !e.provisional &&
                e.id === question.id &&
                e.scope === freshScope &&
                e.sessionID !== question.sessionID,
            )
            const handledOwners = state.handledQuestions.get(freshHandledKey)
            const hasOtherHandledOwner =
              handledOwners !== undefined && [...handledOwners].some((sid) => sid !== question.sessionID)
            if (otherSessionInFlight || hasOtherHandledOwner) {
              finish({
                _tag: "rejected",
                err: new Error("Probed scope already tracks a different session for question ID"),
              })
              return
            }
            const sameSessionInFlight = [...state.inFlightQuestions].some(
              (e) =>
                e !== inFlightEntry &&
                !e.provisional &&
                e.id === question.id &&
                e.scope === freshScope &&
                e.sessionID === question.sessionID,
            )
            if (
              matches.some((item) => item.sessionID === question.sessionID) &&
              state.notFoundQuestionRoutes.has(replyNotFoundKey(question.id, question.sessionID, freshScope))
            ) {
              finish({
                _tag: "rejected",
                err: new Error("Question returned 404 previously but remains pending in probed scope"),
              })
              return
            }
            if (
              sameSessionInFlight ||
              handledOwners?.has(question.sessionID) === true ||
              state.notFoundQuestionRoutes.has(replyNotFoundKey(question.id, question.sessionID, freshScope))
            ) {
              finish({ _tag: "deduped" })
              return
            }
            if (freshScope !== lexicalScope && !matches.some((item) => item.sessionID === question.sessionID)) {
              finish({
                _tag: "rejected",
                err: new Error("Probed alias scope does not contain pending question for session"),
              })
              return
            }
            inFlightEntry.scope = freshScope
            inFlightEntry.routeKey = transportRoute !== undefined ? routeCacheKey(transportRoute) : undefined
            inFlightEntry.transportWorkspace = transportRoute?.workspace
            inFlightEntry.provisional = false
            inFlightEntry.scopeConfirmed = true
          }

          if (settled || isTeardownReady()) {
            finish({ _tag: "aborted" })
            return
          }
          const intendedScope = resolvedScope
          const expectedHeader = encodeExpectedScopeHeader(intendedScope)
          const res = await input.client.question.reject(
            {
              requestID: question.id,
              directory: transportRoute?.directory,
              workspace: transportRoute?.workspace,
            },
            {
              signal: combinedSignal,
              redirect: "manual",
              parseAs: "json",
              fetch: observedHttpFetch,
              ...(expectedHeader !== undefined ? { headers: { [EXPECTED_SCOPE_HEADER]: expectedHeader } } : {}),
            },
          )
          if (settled || isTeardownReady()) {
            finish({ _tag: "aborted" })
            return
          }
          const okReply = !res.error && (res.response === undefined || res.response.ok) && res.data === true
          const workspaceConfirmedNow =
            transportRoute?.workspace !== undefined && state.confirmedWorkspaces.has(transportRoute.workspace)
          const confirmedWorkspaceScope =
            workspaceConfirmedNow && transportRoute?.workspace !== undefined
              ? JSON.stringify(["ws", transportRoute.workspace])
              : undefined
          // Confirmed transport workspace takes strict precedence over any stale cached in-flight scope.
          const promotedScopeBeforeReply = confirmedWorkspaceScope ?? inFlightEntry.scope
          const scopeConfirmedBeforeReply = inFlightEntry.scopeConfirmed || workspaceConfirmedNow
          if (confirmedWorkspaceScope !== undefined) {
            inFlightEntry.scope = confirmedWorkspaceScope
            inFlightEntry.scopeConfirmed = true
          }
          const parsedReplyHeader = parseScopeHeader(res.response?.headers)
          if (!applyObservedScopeHeader(parsedReplyHeader)) {
            finish({ _tag: "aborted" })
            return
          }
          const nonFixedMismatch = findNonFixedWorkspaceScopeMismatch(
            parsedReplyHeader,
            explicitWorkspace ?? inFlightEntry.explicitWorkspace,
            transportRoute?.workspace,
          )
          if (nonFixedMismatch !== undefined) {
            markScopeHeaderSeen(state)
            recordParsedScopeFixedState(state, parsedReplyHeader)
            finish({
              _tag: "rejected",
              err: new Error(`Question ${question.id} rejection ${nonFixedMismatch}`),
            })
            return
          }
          const replyHeaderScope = learnServerScope(state, transportRoute, res.response?.headers)
          const fixedConflict =
            inFlightEntry.conflictingFixedWorkspace ??
            (explicitWorkspace !== undefined &&
            state.serverFixedWorkspace !== undefined &&
            state.serverFixedWorkspace !== explicitWorkspace
              ? state.serverFixedWorkspace
              : undefined)
          if (fixedConflict !== undefined) {
            finish({
              _tag: "rejected",
              err: new Error(
                `Question ${question.id} targeting workspace ${explicitWorkspace ?? inFlightEntry.explicitWorkspace} cannot be resolved by fixed workspace ${fixedConflict}`,
              ),
            })
            return
          }
          if (
            okReply &&
            scopeConfirmedBeforeReply &&
            replyHeaderScope !== undefined &&
            replyHeaderScope !== promotedScopeBeforeReply
          ) {
            finish({
              _tag: "rejected",
              err: new Error(
                `Question ${question.id} rejection resolved to scope ${replyHeaderScope} instead of confirmed scope ${promotedScopeBeforeReply}`,
              ),
            })
            return
          }
          if (
            okReply &&
            state.sawAnyScopeHeader &&
            replyHeaderScope === undefined
          ) {
            finish({
              _tag: "rejected",
              err: new Error(
                `Question ${question.id} rejection returned without valid scope header for ${promotedScopeBeforeReply}`,
              ),
            })
            return
          }
          if (
            okReply &&
            replyHeaderScope === undefined &&
            !state.sawAnyScopeHeader &&
            (!state.preflightPending || scopeConfirmedBeforeReply)
          ) {
            acceptedHeaderlessConfirmedReply = true
          }
          if (
            (okReply || isExpectedNotFound(res.response)) &&
            promotedScopeBeforeReply !== intendedScope &&
            replyHeaderScope !== undefined &&
            replyHeaderScope !== promotedScopeBeforeReply
          ) {
            finish({
              _tag: "rejected",
              err: new Error(
                `Question ${question.id} rejection resolved to scope ${replyHeaderScope} diverging from promoted scope ${promotedScopeBeforeReply}`,
              ),
            })
            return
          }
          if (!okReply && isExpectedNotFound(res.response)) {
            if (replyHeaderScope !== undefined && replyHeaderScope !== intendedScope) {
              finish({
                _tag: "rejected",
                err: new Error(
                  `Question ${question.id} rejection returned 404 from scope ${replyHeaderScope} instead of ${intendedScope}`,
                ),
              })
              return
            }
            if (state.sawAnyScopeHeader && replyHeaderScope === undefined) {
              finish({
                _tag: "rejected",
                err: new Error(`Question ${question.id} rejection returned 404 without scope header for ${intendedScope}`),
              })
              return
            }
            if (
              replyHeaderScope === undefined &&
              !state.sawAnyScopeHeader &&
              (!state.preflightPending || scopeConfirmedBeforeReply)
            ) {
              acceptedHeaderlessConfirmedReply = true
            }
            if (!state.preflightPending) {
              const verifyRes = await input.client.question.list(
                { directory: transportRoute?.directory, workspace: transportRoute?.workspace },
                {
                  signal: combinedSignal,
                  redirect: "manual",
                  parseAs: "json",
                  fetch: observedHttpFetch,
                  ...(expectedHeader !== undefined ? { headers: { [EXPECTED_SCOPE_HEADER]: expectedHeader } } : {}),
                },
              )
              if (settled || isTeardownReady()) {
                finish({ _tag: "aborted" })
                return
              }
              const verifyErr = "error" in verifyRes ? verifyRes.error : undefined
              if (
                verifyErr !== undefined ||
                (verifyRes.response !== undefined && !verifyRes.response.ok) ||
                !isValidPendingList(verifyRes.data)
              ) {
                finish({
                  _tag: "rejected",
                  err: extractSdkError(verifyErr ?? res.error, verifyRes.response ?? res.response),
                })
                return
              }
              const promotedScopeBeforeVerify = inFlightEntry.scope
              const scopeConfirmedBeforeVerify = inFlightEntry.scopeConfirmed
              const parsedVerifyHeader = parseScopeHeader(verifyRes.response?.headers)
              if (!applyObservedScopeHeader(parsedVerifyHeader)) {
                finish({ _tag: "aborted" })
                return
              }
              const verifyNonFixedMismatch = findNonFixedWorkspaceScopeMismatch(
                parsedVerifyHeader,
                explicitWorkspace ?? inFlightEntry.explicitWorkspace,
                transportRoute?.workspace,
              )
              if (verifyNonFixedMismatch !== undefined) {
                markScopeHeaderSeen(state)
                recordParsedScopeFixedState(state, parsedVerifyHeader)
                finish({
                  _tag: "rejected",
                  err: new Error(`Question ${question.id} 404 verification ${verifyNonFixedMismatch}`),
                })
                return
              }
              const verifyHeaderScope = learnServerScope(state, transportRoute, verifyRes.response?.headers)
              if (
                (verifyHeaderScope !== undefined && verifyHeaderScope !== intendedScope) ||
                (state.sawAnyScopeHeader && verifyHeaderScope === undefined)
              ) {
                finish({
                  _tag: "rejected",
                  err: new Error(
                    `Question ${question.id} 404 verification resolved to scope ${verifyHeaderScope ?? "missing"} instead of ${intendedScope}`,
                  ),
                })
                return
              }
              const confirmedScope =
                scopeConfirmedBeforeVerify && promotedScopeBeforeVerify !== intendedScope
                  ? promotedScopeBeforeVerify
                  : inFlightEntry.scopeConfirmed && inFlightEntry.scope !== intendedScope
                    ? inFlightEntry.scope
                    : undefined
              if (confirmedScope !== undefined) {
                finish({
                  _tag: "rejected",
                  err: new Error(
                    `Question ${question.id} 404 verification scope ${intendedScope} diverged from confirmed scope ${confirmedScope}`,
                  ),
                })
                return
              }
              if (verifyRes.data.some((item) => item.id === question.id && item.sessionID === question.sessionID)) {
                finish({
                  _tag: "rejected",
                  err: new Error(`Question ${question.id} returned 404 on reject but remains pending in scope ${intendedScope}`),
                })
                return
              }
            }
          }
          finish({ _tag: "resolved", res, intendedScope })
        } catch (err) {
          if (settled) return
          if (isTeardownReady()) {
            finish({ _tag: "aborted" })
            return
          }
          finish({ _tag: "rejected", err })
        }
      })()
    })

    state.pendingReplyTasks.add(task)
    void task.finally(() => {
      state.pendingReplyTasks.delete(task)
    })
    return task
  }

  const moveConfirmTimeoutMs = input.moveConfirmTimeoutMs ?? ABORT_POST_TIMEOUT_MS
  const admissionTimeoutMs = input.admissionTimeoutMs ?? ADMISSION_TIMEOUT_MS

  const enqueueDuringMoveConfirm = (
    envelope: GlobalEvent,
    fromDrain: boolean,
    arrivedAtMs: number,
    eventSeq: number,
    queuedBeforeFixedDiscovery?: boolean,
  ): boolean => {
    const heldWithoutActive =
      state.activeMoveConfirm === undefined &&
      state.replayingMoveConfirmations === 0 &&
      isHttpSubmitHold() &&
      state.moveConfirmQueue.length > 0
    if (state.activeMoveConfirm === undefined && !heldWithoutActive) return false
    if (state.moveConfirmQueue.length >= MAX_PENDING_MOVE_EVENTS) {
      const err = new Error(`Move confirmation event buffer exceeded ${MAX_PENDING_MOVE_EVENTS} events`)
      recordAndEmitError(state, err, safeFormatRunError(err), emit)
      state.bufferOverflow = true
      reconsider(false)
      return true
    }
    if (
      !fromDrain &&
      state.admissionWaitTimer !== undefined &&
      !state.requestAdmittedOnStream &&
      envelope.workspace === undefined &&
      envelope.payload.type === SessionTreeActivityEvent.Activity.type &&
      "properties" in envelope.payload
    ) {
      const decoded = decodeTreeActivity(envelope.payload.properties, { onExcessProperty: "error" })
      if (
        Option.isSome(decoded) &&
        decoded.value.rootID === state.watchRootID &&
        decoded.value.sessionID === state.selectedSessionID &&
        decoded.value.messageID === state.requestMessageID &&
        decoded.value.active >= 1
      ) {
        clearTimeout(state.admissionWaitTimer)
        state.admissionWaitTimer = undefined
      }
    }
    const effectiveQueuedBeforeFixed = queuedBeforeFixedDiscovery ?? state.serverFixedWorkspace === undefined
    const moveTarget = extractPendingForeignMove(
      envelope,
      eventSeq,
      state.watchedSessions,
      undefined,
      effectiveQueuedBeforeFixed,
    )
    state.moveConfirmQueue.push({
      _tag: "event",
      envelope,
      fromDrain,
      queuedAtMs: arrivedAtMs,
      eventSeq,
      queuedBeforeFixedDiscovery: effectiveQueuedBeforeFixed,
      ...(moveTarget !== undefined ? { moveTarget } : {}),
    })
    if ((state.httpFailed || state.httpSubmitFailed) && !fromDrain && isZeroActivityFrameForWatchRoot(envelope)) {
      isTeardownReady()
    }
    if (heldWithoutActive && !isHttpSubmitHold() && state.replayingMoveConfirmations === 0) {
      resumeHeldMoveQueue()
    }
    return true
  }

  const parseValidMoveLocation = (
    loc: unknown,
  ): { readonly directory: string | undefined; readonly workspaceID: string | undefined } | undefined => {
    if (!isPlainRecord(loc)) return undefined
    if (loc.directory !== undefined && (typeof loc.directory !== "string" || loc.directory.length === 0)) {
      return undefined
    }
    if (loc.workspaceID !== undefined && (typeof loc.workspaceID !== "string" || loc.workspaceID.length === 0)) {
      return undefined
    }
    if (loc.directory === undefined && loc.workspaceID === undefined) return undefined
    return { directory: loc.directory, workspaceID: loc.workspaceID }
  }

  const extractPendingForeignMove = (
    envelope: GlobalEvent,
    eventSeq: number,
    watched: ReadonlySet<string> = state.watchedSessions,
    projectedWorkspaces?: ReadonlyMap<string, string | undefined>,
    ignoreFixedWorkspace = false,
  ): MoveConfirmTarget | undefined => {
    if (!ignoreFixedWorkspace && state.serverFixedWorkspace !== undefined) return undefined
    const payload = envelope.payload
    if (payload.type !== "session.next.moved" || !("properties" in payload)) return undefined
    const props = payload.properties as {
      readonly sessionID?: unknown
      readonly location?: unknown
    }
    if (typeof props?.sessionID !== "string" || !watched.has(props.sessionID)) return undefined
    const sid = props.sessionID
    const loc = parseValidMoveLocation(props.location)
    if (loc === undefined) return undefined
    const movedDir = loc.directory
    const movedWs = loc.workspaceID
    if (movedWs === undefined || envelope.workspace !== movedWs) return undefined
    const conflictsWithFixed = state.serverFixedWorkspace !== undefined && state.serverFixedWorkspace !== movedWs
    const sameWorkspace =
      !conflictsWithFixed &&
      (projectedWorkspaces !== undefined && projectedWorkspaces.has(sid)
        ? projectedWorkspaces.get(sid) === movedWs
        : ignoreFixedWorkspace
          ? state.sessionRoutes.get(sid)?.workspace === movedWs
          : matchesSessionWorkspace(state, sid, envelope))
    if (sameWorkspace) return undefined
    if (eventSeq <= (routeConfirmedSeqBySession.get(sid) ?? 0)) return undefined
    return { sid, movedWs, movedDir, moveEnvelope: envelope }
  }

  const applyConfirmedMoveOutcome = (
    target: MoveConfirmTarget,
    outcome: Extract<PrefetchedMoveOutcome, { readonly _tag: "ok" }>,
  ): string | undefined => {
    const curRoute = state.sessionRoutes.get(target.sid)
    const parsedScope = outcome.parsedScope
    const sess = outcome.sess
    // Validate target, established fixed workspace, prior confirmed workspaces, and returned
    // workspace scope BEFORE mutating trusted workspaces, confirmation watermarks, or route caches.
    if (sess.workspaceID !== target.movedWs) {
      return `Session ${target.sid} move to workspace ${target.movedWs} could not be confirmed (server reports ${sess.workspaceID ?? "local"})`
    }
    if (state.serverFixedWorkspace !== undefined && state.serverFixedWorkspace !== target.movedWs) {
      return `Session ${target.sid} move to workspace ${target.movedWs} conflicts with server fixed workspace ${state.serverFixedWorkspace}`
    }
    const fixedConflict = findFixedWorkspaceConflict(state, parsedScope)
    if (fixedConflict !== undefined) {
      return fixedConflict
    }
    if (parsedScope.kind === "valid") {
      if (parsedScope.fixedWorkspace !== undefined && parsedScope.fixedWorkspace !== target.movedWs) {
        return `Session ${target.sid} move to workspace ${target.movedWs} conflicts with server fixed workspace ${parsedScope.fixedWorkspace}`
      }
      const headerWs = workspaceFromScope(parsedScope.scope)
      if (headerWs !== undefined && headerWs !== target.movedWs) {
        return `Session ${target.sid} move to workspace ${target.movedWs} conflicts with response scope workspace ${headerWs}`
      }
    }
    if (parsedScope.kind !== "absent") {
      markScopeHeaderSeen(state)
      if (acceptedHeaderlessConfirmedReply) {
        acceptedHeaderlessConfirmedReply = false
        return "Server emitted x-opencode-scope after accepting a confirmed reply without a scope header"
      }
    }
    if (parsedScope.kind === "valid") {
      recordParsedScopeFixedState(state, parsedScope)
      recordTrustedWorkspace(state, target.sid, workspaceFromScope(parsedScope.scope))
      if (input.initialRoute.workspace === undefined && parsedScope.scope !== replyScopeKey(input.initialRoute)) {
        state.aliasRouteKeys.add(routeCacheKey(input.initialRoute))
      }
      if (state.authorizedSessions.has(target.sid)) {
        const prevScopeCount = state.observedPreflightScopes.size
        state.observedPreflightScopes.add(parsedScope.scope)
        if (state.preflightPending && state.observedPreflightScopes.size !== prevScopeCount) {
          state.preflightRouteVersion += 1
        }
        const concrete = concreteRouteFromScope(parsedScope.scope, curRoute?.directory)
        if (concrete !== undefined) recordPreflightRoute(state, concrete)
      }
    }
    routeConfirmedSeqBySession.set(
      target.sid,
      Math.max(routeConfirmedSeqBySession.get(target.sid) ?? 0, outcome.batchStartedSeq),
    )
    const nextRoute: RouteKey = {
      directory: sess.directory ?? target.movedDir ?? curRoute?.directory,
      workspace: target.movedWs,
    }
    const confirmedWorkspaceScope = JSON.stringify(["ws", target.movedWs])
    setSessionRoute(state, target.sid, nextRoute)
    // Invalidate any stale directory-specific route scope mappings for this workspace
    // so subsequent replies from older directories in target.movedWs enforce target.movedWs.
    for (const [key, cached] of [...state.resolvedRouteScopes.entries()]) {
      if (cached === confirmedWorkspaceScope) continue
      try {
        const parsedKey: unknown = JSON.parse(key)
        if (Array.isArray(parsedKey) && parsedKey[1] === target.movedWs) {
          state.resolvedRouteScopes.delete(key)
        }
      } catch {}
    }
    state.resolvedRouteScopes.set(routeCacheKey(nextRoute), confirmedWorkspaceScope)
    if (target.moveEnvelope.directory && target.moveEnvelope.directory !== "global") {
      state.resolvedRouteScopes.set(
        routeCacheKey({ directory: target.moveEnvelope.directory, workspace: target.movedWs }),
        confirmedWorkspaceScope,
      )
    }
    state.confirmedWorkspaces.add(target.movedWs)
    for (const entry of state.inFlightPermissions) {
      if (
        !entry.provisional &&
        (entry.transportWorkspace === target.movedWs || (!entry.scopeConfirmed && entry.scope === confirmedWorkspaceScope))
      ) {
        entry.scope = confirmedWorkspaceScope
        entry.scopeConfirmed = true
      }
    }
    for (const entry of state.inFlightQuestions) {
      if (
        !entry.provisional &&
        (entry.transportWorkspace === target.movedWs || (!entry.scopeConfirmed && entry.scope === confirmedWorkspaceScope))
      ) {
        entry.scope = confirmedWorkspaceScope
        entry.scopeConfirmed = true
      }
    }
    recordObservedExecDir(state, target.sid, target.moveEnvelope)
    if (state.preflightPending) state.preflightRouteVersion += 1
    lastConfirmedMoveMs = Math.max(lastConfirmedMoveMs, performance.now())
    state.ceilingDeadlineMs = undefined
    return undefined
  }

  const startSingleMovePrefetch = (target: MoveConfirmTarget, batchStartedSeq: number): PrefetchedMoveHandle => {
    const moveAbort = new AbortController()
    const envDir =
      target.moveEnvelope.directory && target.moveEnvelope.directory !== "global"
        ? target.moveEnvelope.directory
        : undefined
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let handle!: PrefetchedMoveHandle
    const promise = (async (): Promise<PrefetchedMoveOutcome> => {
      let onAbort: (() => void) | undefined
      try {
        const signal = AbortSignal.any([streamAbort.signal, moveAbort.signal])
        const deadlineOrAbortPromise = new Promise<PrefetchedMoveOutcome>((resolve) => {
          const resolveAborted = () => {
            const err = abortReasonOf(
              moveAbort.signal.aborted ? moveAbort.signal : streamAbort.signal,
              new DOMException("Aborted", "AbortError"),
            )
            resolve({ _tag: "error", err })
          }
          if (moveAbort.signal.aborted || streamAbort.signal.aborted) {
            resolveAborted()
            return
          }
          onAbort = resolveAborted
          moveAbort.signal.addEventListener("abort", resolveAborted, { once: true })
          streamAbort.signal.addEventListener("abort", resolveAborted, { once: true })
          deadlineTimer = setTimeout(() => {
            resolve({
              _tag: "error",
              err: new Error(`Timed out confirming session ${target.sid} move to workspace ${target.movedWs}`),
            })
            moveAbort.abort()
          }, moveConfirmTimeoutMs)
          deadlineTimer.unref?.()
          state.pendingMoveTimers.add(deadlineTimer)
        })
        const fetchPromise = (async (): Promise<PrefetchedMoveOutcome> => {
          try {
            const res = await input.client.session.get(
              { sessionID: target.sid },
              { throwOnError: true, signal, parseAs: "json", fetch: movePrefetchFetch },
            )
            const getErr = "error" in res ? res.error : undefined
            if (getErr !== undefined || (res.response !== undefined && !res.response.ok)) {
              return { _tag: "error", err: extractSdkError(getErr, res.response) }
            }
            const parsedScope = parseScopeHeader(res.response?.headers)
            const sess = validateSessionRecord(res.data, target.sid)
            return { _tag: "ok", batchStartedSeq, parsedScope, sess }
          } catch (err) {
            return { _tag: "error", err }
          }
        })()
        const outcome = await Promise.race([fetchPromise, deadlineOrAbortPromise])
        handle.outcome = outcome
        return outcome
      } finally {
        if (onAbort !== undefined) {
          moveAbort.signal.removeEventListener("abort", onAbort)
          streamAbort.signal.removeEventListener("abort", onAbort)
        }
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer)
          state.pendingMoveTimers.delete(deadlineTimer)
          deadlineTimer = undefined
        }
        state.inFlightMovePrefetches.delete(handle)
      }
    })()
    handle = {
      sid: target.sid,
      movedWs: target.movedWs,
      movedDir: target.movedDir,
      envDir,
      batchStartedSeq,
      abort: moveAbort,
      promise,
    }
    if (handle.outcome === undefined) {
      state.inFlightMovePrefetches.add(handle)
    }
    return handle
  }

  const failMoveConfirmation = (err: unknown): void => {
    if (state.terminated || streamAbort.signal.aborted) return
    abortAllMovePrefetches()
    state.activeMoveConfirm = undefined
    state.moveConfirmQueue.length = 0
    recordAndEmitError(state, err, safeFormatRunError(err), emit)
    if (state.preflightPending) {
      state.preflightFailed = true
    }
    if (!state.preflightPending) {
      state.streamClosed = true
      streamAbort.abort()
    }
    reconsider(false)
  }

  const replayMoveConfirmQueue = (failConfirmation: (err: unknown) => void = failMoveConfirmation): boolean => {
    let anyRouteUpdated = false
    state.replayingMoveConfirmations += 1
    try {
      while (
        state.moveConfirmQueue.length > 0 &&
        !state.terminated &&
        !streamAbort.signal.aborted &&
        state.activeMoveConfirm === undefined
      ) {
        const head = state.moveConfirmQueue[0]!
        if (head._tag === "http_settled") {
          state.moveConfirmQueue.shift()
          syncWatchdogDeadlines(head.queuedAtMs, false)
          if (fireOverdueWatchdog(head.queuedAtMs)) {
            if (isTeardownReady()) abortAllMovePrefetches()
            if (state.terminated) break
            continue
          }
          applyHttpSettled(head.queuedAtMs)
          continue
        }
        if (!head.fromDrain) {
          syncWatchdogDeadlines(head.queuedAtMs, false)
          if (fireOverdueWatchdog(head.queuedAtMs)) {
            if (isTeardownReady()) abortAllMovePrefetches()
            if (state.terminated) break
          }
        }
        // Preserve head.moveTarget unconditionally once a confirmation obligation was captured so
        // mid-flight fixed-workspace discovery (even matching headMove.movedWs) can never discard
        // an in-flight GET outcome returning a mismatched workspace.
        const headMove =
          head.moveTarget ??
          extractPendingForeignMove(
            head.envelope,
            head.eventSeq,
            state.watchedSessions,
            undefined,
            head.queuedBeforeFixedDiscovery === true,
          )
        if (headMove !== undefined && isTeardownReady()) {
          head.prefetchedMove?.abort.abort()
          state.moveConfirmQueue.shift()
          continue
        }
        if (headMove !== undefined && head.prefetchedMove?.outcome?._tag === "ok") {
          const confirmedOutcome = head.prefetchedMove.outcome
          state.moveConfirmQueue.shift()
          // Fail closed unconditionally whenever GET cannot confirm headMove.movedWs before
          // installing any replacement route, so late SSE output from headMove.movedWs can never
          // be silently discarded.
          const moveErr = applyConfirmedMoveOutcome(headMove, confirmedOutcome)
          if (moveErr !== undefined) {
            failConfirmation(new Error(moveErr))
            break
          }
          anyRouteUpdated = true
          continue
        }
        if (headMove !== undefined) {
          if (head.prefetchedMove?.outcome?._tag === "error") {
            if (isHttpSubmitHold()) {
              // Hold settled confirmation errors while raw non-2xx headers await late admission or failSubmit.
              break
            }
            state.moveConfirmQueue.shift()
            failConfirmation(head.prefetchedMove.outcome.err)
            break
          }
          if (isHttpSubmitHold()) {
            // Pause starting a new GET while raw non-2xx headers await either late admission or failSubmit.
            break
          }
          if (state.serverFixedWorkspace !== undefined && state.serverFixedWorkspace !== headMove.movedWs) {
            head.prefetchedMove?.abort.abort()
            state.moveConfirmQueue.shift()
            failConfirmation(
              new Error(
                `Session ${headMove.sid} move to workspace ${headMove.movedWs} cannot be confirmed after fixed workspace ${state.serverFixedWorkspace} discovery`,
              ),
            )
            break
          }
          // Conservative sound confirmation: confirm ambiguous foreign moves via read-only GET
          // while preserving strict FIFO order and historical execution origins for all queued events.
          startMoveConfirmationBatch([{ item: head, target: headMove }], head.queuedAtMs)
          break
        }
        head.prefetchedMove?.abort.abort()
        state.moveConfirmQueue.shift()
        if (head.fromDrain) {
          applyDrainedEvent(head.envelope, head.queuedAtMs, head.eventSeq, head.queuedBeforeFixedDiscovery)
          continue
        }
        processEvent(
          head.envelope,
          state.preflightPending,
          head.queuedAtMs,
          head.eventSeq,
          head.queuedBeforeFixedDiscovery,
        )
      }
    } finally {
      state.replayingMoveConfirmations -= 1
    }
    return anyRouteUpdated
  }

  const resumeHeldMoveQueue = (): void => {
    if (
      state.terminated ||
      streamAbort.signal.aborted ||
      state.activeMoveConfirm !== undefined ||
      state.replayingMoveConfirmations > 0 ||
      state.moveConfirmQueue.length === 0 ||
      isHttpSubmitHold()
    ) {
      return
    }
    const anyRouteUpdated = replayMoveConfirmQueue(failMoveConfirmation)
    if (state.terminated || streamAbort.signal.aborted) {
      abortAllMovePrefetches()
      return
    }
    if (state.activeMoveConfirm === undefined) {
      if (fireOverdueWatchdog(performance.now())) return
    }
    reconsider(anyRouteUpdated)
  }

  const startMoveConfirmationBatch = (batchItems: ReadonlyArray<BatchMoveItem>, eventNowMs?: number): void => {
    if (state.activeMoveConfirm !== undefined || isTeardownReady() || isHttpSubmitHold() || batchItems.length === 0) {
      return
    }
    const checkNow = eventNowMs ?? performance.now()
    syncWatchdogDeadlines(checkNow, false)
    if (fireOverdueWatchdog(checkNow)) return
    const first = batchItems[0]!.target
    const batchAbort = new AbortController()
    let failed = false
    let settled = false
    let activeEntry!: ActiveMoveConfirmation

    for (const entry of batchItems) {
      if (entry.item.moveTarget === undefined) {
        entry.item.moveTarget = entry.target
      }
      if (entry.item.prefetchedMove === undefined) {
        // Advance confirmation watermark strictly to this move's own eventSeq, never past later queued moves
        entry.item.prefetchedMove = startSingleMovePrefetch(entry.target, entry.item.eventSeq)
      }
    }
    const headHandle = batchItems[0]!.item.prefetchedMove!
    batchAbort.signal.addEventListener(
      "abort",
      () => {
        headHandle.abort.abort()
        for (const handle of state.inFlightMovePrefetches) {
          if (handle.outcome === undefined) handle.abort.abort()
        }
      },
      { once: true },
    )

    const failConfirmation = (err: unknown) => {
      if (failed || state.terminated || streamAbort.signal.aborted) return
      failed = true
      if (state.activeMoveConfirm === activeEntry) {
        state.activeMoveConfirm = undefined
      }
      failMoveConfirmation(err)
    }

    const promise = (async () => {
      try {
        await headHandle.promise
        if (failed || state.terminated || streamAbort.signal.aborted) return
        if (state.activeMoveConfirm === activeEntry) {
          state.activeMoveConfirm = undefined
        }
        const anyRouteUpdated = replayMoveConfirmQueue(failConfirmation)
        if (state.terminated || streamAbort.signal.aborted) {
          abortAllMovePrefetches()
        }
        if (state.activeMoveConfirm === undefined && !state.terminated && !streamAbort.signal.aborted) {
          if (fireOverdueWatchdog(performance.now())) return
        }
        reconsider(anyRouteUpdated)
      } catch (err) {
        failConfirmation(err)
      } finally {
        settled = true
        if (state.activeMoveConfirm === activeEntry) {
          state.activeMoveConfirm = undefined
        }
        reconsider(false)
      }
    })()
    activeEntry = { sessionID: first.sid, targetWs: first.movedWs, promise, abort: batchAbort }
    if (!settled && !state.terminated && !streamAbort.signal.aborted) {
      state.activeMoveConfirm = activeEntry
      reconsider(false)
    }
  }

  const processEvent = (
    envelope: GlobalEvent,
    deferReplies = false,
    eventNowMs?: number,
    eventSeq?: number,
    queuedBeforeFixedDiscovery?: boolean,
  ): void => {
    if (state.terminated) return
    const payload = envelope.payload
    const eventType: string = payload.type
    // Filter workspace-tagged session.tree.activity at ingress before move-queue buffering
    if (eventType === SessionTreeActivityEvent.Activity.type && envelope.workspace !== undefined) return
    const resolvedNowMs = eventNowMs ?? performance.now()
    const resolvedSeq = eventSeq ?? state.nextEventSeq
    const allowPriorTrusted = queuedBeforeFixedDiscovery === true
    if (enqueueDuringMoveConfirm(envelope, false, resolvedNowMs, resolvedSeq, queuedBeforeFixedDiscovery)) return

    if (eventType === SessionTreeActivityEvent.Activity.type) {
      if (!("properties" in payload)) return
      const decoded = decodeTreeActivity(payload.properties, { onExcessProperty: "error" })
      if (Option.isNone(decoded)) return
      const props = decoded.value
      if (props.rootID !== state.watchRootID) return
      recordObservedExecDir(state, state.watchRootID, envelope)
      if (props.sessionID !== state.watchRootID) recordObservedExecDir(state, props.sessionID, envelope)
      state.treeActive = props.active
      if (
        props.sessionID === state.selectedSessionID &&
        props.messageID === state.requestMessageID &&
        props.active >= 1
      ) {
        state.requestAdmittedOnStream = true
        if (state.admissionWaitTimer !== undefined) {
          clearTimeout(state.admissionWaitTimer)
          state.admissionWaitTimer = undefined
        }
      }
      isTeardownReady()
      reconsider(true, eventNowMs)
      return
    }

    if (payload.type === "session.created" || payload.type === "session.updated") {
      const info = payload.properties.info
      if (state.watchedSessions.has(info.id)) {
        const matchesSelfCurrent = matchesSessionWorkspace(state, info.id, envelope)
        const matchesSelfOrigin = matchesSessionExecutionOrigin(state, info.id, envelope, allowPriorTrusted)
        const matchesParentOrigin =
          info.parentID !== undefined &&
          state.watchedSessions.has(info.parentID) &&
          matchesSessionExecutionOrigin(state, info.parentID, envelope, allowPriorTrusted)
        if (!matchesSelfOrigin && !matchesParentOrigin) return
        if (matchesParentOrigin && info.parentID !== undefined) {
          recordObservedExecDir(state, info.parentID, envelope, allowPriorTrusted)
          if (payload.type === "session.created") {
            recordTrustedWorkspace(state, info.id, envelope.workspace)
            recordTrustedWorkspace(state, info.id, info.workspaceID)
          }
        }
        if (matchesSelfOrigin || (matchesParentOrigin && payload.type === "session.created")) {
          recordObservedExecDir(state, info.id, envelope, allowPriorTrusted)
        }
        if (
          matchesSelfCurrent &&
          (payload.type === "session.updated" || !state.sessionRoutes.has(info.id)) &&
          !(resolvedSeq <= (routeConfirmedSeqBySession.get(info.id) ?? 0))
        ) {
          setSessionRoute(state, info.id, { directory: info.directory, workspace: info.workspaceID })
        }
        reconsider(true, eventNowMs)
        return
      }
      if (info.parentID !== undefined && state.watchedSessions.has(info.parentID)) {
        if (!matchesSessionExecutionOrigin(state, info.parentID, envelope, allowPriorTrusted)) return
        recordObservedExecDir(state, info.parentID, envelope, allowPriorTrusted)
        const route: RouteKey = { directory: info.directory, workspace: info.workspaceID }
        state.watchedSessions.add(info.id)
        if (payload.type === "session.created" && envelope.workspace !== undefined) {
          recordTrustedWorkspace(state, info.id, envelope.workspace)
        }
        setSessionRoute(state, info.id, route)
        recordObservedExecDir(state, info.id, envelope, allowPriorTrusted)
        if (!state.isCyclicAncestry && state.authorizedSessions.has(info.parentID)) {
          authorizeSession(state, info.id)
        }
        reconsider(true, eventNowMs)
      }
      return
    }

    if (eventType === "session.next.moved") {
      if (!("properties" in payload)) return
      const props = payload.properties as {
        readonly sessionID?: unknown
        readonly location?: unknown
      }
      if (typeof props?.sessionID !== "string" || !state.watchedSessions.has(props.sessionID)) return
      const sid = props.sessionID
      const loc = parseValidMoveLocation(props.location)
      if (loc === undefined) return
      const movedDir = loc.directory
      const movedWs = loc.workspaceID
      const conflictsWithFixed =
        movedWs !== undefined &&
        envelope.workspace === movedWs &&
        state.serverFixedWorkspace !== undefined &&
        state.serverFixedWorkspace !== movedWs
      const sameWorkspace =
        !conflictsWithFixed &&
        (queuedBeforeFixedDiscovery === true
          ? (envelope.workspace === undefined || envelope.workspace === state.sessionRoutes.get(sid)?.workspace) &&
            (movedWs === undefined || movedWs === envelope.workspace)
          : matchesSessionWorkspace(state, sid, envelope) && (movedWs === undefined || movedWs === envelope.workspace))
      if (sameWorkspace) {
        if (
          movedWs !== undefined &&
          envelope.workspace === movedWs &&
          state.serverFixedWorkspace === undefined &&
          !state.sawNonFixedScopeHeader
        ) {
          state.preFixedExplicitWorkspaces.add(movedWs)
        }
        recordObservedExecDir(state, sid, envelope, allowPriorTrusted)
        if (!(resolvedSeq <= (routeConfirmedSeqBySession.get(sid) ?? 0))) {
          setSessionRoute(state, sid, {
            directory: movedDir ?? state.sessionRoutes.get(sid)?.directory,
            workspace: movedWs,
          })
        }
        reconsider(true, eventNowMs)
        return
      }
      const effectiveUnfixed = queuedBeforeFixedDiscovery === true || state.serverFixedWorkspace === undefined
      if (
        effectiveUnfixed &&
        movedWs !== undefined &&
        envelope.workspace === movedWs &&
        !state.terminated &&
        !streamAbort.signal.aborted &&
        !isTeardownReady()
      ) {
        if (resolvedSeq <= (routeConfirmedSeqBySession.get(sid) ?? 0)) {
          recordObservedExecDir(state, sid, envelope, allowPriorTrusted)
          return
        }
        if (!deferReplies) {
          syncWatchdogDeadlines(resolvedNowMs, false)
          if (fireOverdueWatchdog(resolvedNowMs)) return
        }
        const moveTarget: MoveConfirmTarget = { sid, movedWs, movedDir, moveEnvelope: envelope }
        const directItem: Extract<QueuedMoveEvent, { readonly _tag: "event" }> = {
          _tag: "event",
          envelope,
          fromDrain: deferReplies,
          queuedAtMs: resolvedNowMs,
          eventSeq: resolvedSeq,
          queuedBeforeFixedDiscovery: true,
          moveTarget,
        }
        if (isHttpSubmitHold()) {
          // Hold move without starting a speculative GET while raw non-2xx headers await admission or failSubmit.
          state.moveConfirmQueue.push(directItem)
          return
        }
        if (state.serverFixedWorkspace !== undefined && state.serverFixedWorkspace !== movedWs) {
          failMoveConfirmation(
            new Error(
              `Session ${sid} move to workspace ${movedWs} cannot be confirmed after fixed workspace ${state.serverFixedWorkspace} discovery`,
            ),
          )
          return
        }
        state.moveConfirmQueue.unshift(directItem)
        startMoveConfirmationBatch([{ item: directItem, target: moveTarget }], resolvedNowMs)
      }
      return
    }

    if (payload.type === "message.updated") {
      const props = payload.properties
      const sid = props.info.sessionID
      if (!matchesSessionExecutionOrigin(state, sid, envelope, allowPriorTrusted)) return
      recordObservedExecDir(state, sid, envelope, allowPriorTrusted)
      if (state.preflightPending || !state.requestAdmittedOnStream) return
      if (state.watchedSessions.has(sid)) reconsider(true, eventNowMs)
      if (
        sid === state.selectedSessionID &&
        props.info.role === "assistant" &&
        input.format !== "json" &&
        state.toggles.get("start") !== true
      ) {
        UI.empty()
        UI.println(`> ${props.info.agent} · ${props.info.modelID}`)
        UI.empty()
        state.toggles.set("start", true)
      }
      return
    }

    if (payload.type === "message.part.delta") {
      const sid = payload.properties.sessionID
      if (!matchesSessionExecutionOrigin(state, sid, envelope, allowPriorTrusted)) return
      recordObservedExecDir(state, sid, envelope, allowPriorTrusted)
      if (state.preflightPending || !state.requestAdmittedOnStream) return
      if (state.watchedSessions.has(sid)) reconsider(true, eventNowMs)
      return
    }

    if (payload.type === "message.part.updated") {
      const part = payload.properties.part
      if (!matchesSessionExecutionOrigin(state, part.sessionID, envelope, allowPriorTrusted)) return
      recordObservedExecDir(state, part.sessionID, envelope, allowPriorTrusted)
      if (state.preflightPending || !state.requestAdmittedOnStream) return
      if (state.watchedSessions.has(part.sessionID)) reconsider(true, eventNowMs)
      if (part.sessionID !== state.selectedSessionID) return

      if (part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")) {
        if (emit("tool_use", { part })) return
        if (part.state.status === "completed") {
          if (toolInlineInfo !== undefined) renderToolSync(toolInlineInfo, part, false)
          return
        }
        if (toolInlineInfo !== undefined) renderToolSync(toolInlineInfo, part, true)
        UI.error(part.state.error)
        return
      }

      if (
        part.type === "tool" &&
        (part.tool === "agent" || part.tool === "task") &&
        part.state.status === "running" &&
        input.format !== "json"
      ) {
        if (state.toggles.get(part.id) === true) return
        if (toolInlineInfo !== undefined) renderToolSync(toolInlineInfo, part, false)
        state.toggles.set(part.id, true)
        return
      }

      if (part.type === "step-start") {
        emit("step_start", { part })
        return
      }

      if (part.type === "step-finish") {
        emit("step_finish", { part })
        return
      }

      if (part.type === "text" && part.time?.end) {
        if (emit("text", { part })) return
        const text = part.text.trim()
        if (!text) return
        if (!process.stdout.isTTY) {
          process.stdout.write(text + EOL)
          return
        }
        UI.empty()
        UI.println(text)
        UI.empty()
        return
      }

      if (part.type === "reasoning" && part.time?.end && input.thinking) {
        if (emit("reasoning", { part })) return
        const text = part.text.trim()
        if (!text) return
        const line = `Thinking: ${text}`
        if (process.stdout.isTTY) {
          UI.empty()
          UI.println(`${UI.Style.TEXT_DIM}\u001b[3m${line}\u001b[0m${UI.Style.TEXT_NORMAL}`)
          UI.empty()
          return
        }
        process.stdout.write(line + EOL)
      }
      return
    }

    if (payload.type === "session.status") {
      const sid = payload.properties.sessionID
      if (!state.watchedSessions.has(sid)) return
      if (!matchesSessionExecutionOrigin(state, sid, envelope, allowPriorTrusted)) return
      recordObservedExecDir(state, sid, envelope, allowPriorTrusted)
      if (state.preflightPending) return
      if (sid === state.selectedSessionID) {
        const isIdle = payload.properties.status.type === "idle"
        if (isIdle) {
          state.selectedBusy = false
          if (state.requestAdmittedOnStream) state.selectedIdle = true
        }
        if (!isIdle) {
          state.selectedBusy = true
          state.selectedIdle = false
        }
      }
      reconsider(true, eventNowMs)
      return
    }

    if (payload.type === "session.error") {
      const props = payload.properties
      if (props.sessionID !== undefined) {
        if (!matchesSessionExecutionOrigin(state, props.sessionID, envelope, allowPriorTrusted)) return
        recordObservedExecDir(state, props.sessionID, envelope, allowPriorTrusted)
      }
      if (state.preflightPending || !state.requestAdmittedOnStream) return
      if (!props.error) return
      const isSelected = props.sessionID === state.selectedSessionID
      const isAuthorizedInfra =
        props.sessionID !== undefined &&
        state.authorizedSessions.has(props.sessionID) &&
        isInfrastructureRunError(props.error)
      if (!isSelected && !isAuthorizedInfra) return
      recordAndEmitError(state, props.error, safeFormatRunError(props.error), emit)
      reconsider(false, eventNowMs)
      return
    }

    if (payload.type === "permission.asked") {
      const props = payload.properties
      if (!matchesSessionExecutionOrigin(state, props.sessionID, envelope, allowPriorTrusted)) return
      recordObservedExecDir(state, props.sessionID, envelope, allowPriorTrusted)
      if (!state.authorizedSessions.has(props.sessionID) || isTeardownReady()) return
      if (
        allowPriorTrusted &&
        envelope.workspace !== undefined &&
        state.serverFixedWorkspace !== undefined &&
        envelope.workspace !== state.serverFixedWorkspace
      ) {
        const err = new Error(
          `Permission ${props.id} from workspace ${envelope.workspace} cannot be routed on fixed-workspace server ${state.serverFixedWorkspace}`,
        )
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        void beginAbort("reply_failed")
        return
      }
      const sessionRoute = state.sessionRoutes.get(props.sessionID)
      const fallbackRoute: RouteKey | undefined =
        sessionRoute !== undefined &&
        state.serverFixedWorkspace !== undefined &&
        !isRoutablePreflightRoute(state, sessionRoute)
          ? { directory: sessionRoute.directory, workspace: state.serverFixedWorkspace }
          : sessionRoute
      const concreteDir = envelope.directory && envelope.directory !== "global" ? envelope.directory : undefined
      const originRoute: RouteKey | undefined =
        concreteDir !== undefined
          ? { directory: concreteDir, workspace: envelope.workspace }
          : envelope.workspace !== undefined
            ? {
                directory: sessionRoute?.workspace === envelope.workspace ? sessionRoute.directory : undefined,
                workspace: envelope.workspace,
              }
            : fallbackRoute
      if (originRoute !== undefined && isRoutablePreflightRoute(state, originRoute)) {
        recordPreflightRoute(state, originRoute)
      }
      if (deferReplies || state.preflightPending) {
        if (
          envelope.workspace !== undefined &&
          state.serverFixedWorkspace === undefined &&
          !state.sawNonFixedScopeHeader
        ) {
          state.preFixedExplicitWorkspaces.add(envelope.workspace)
        }
        deferredPreflightRequests.push({
          kind: "permission",
          id: props.id,
          sessionID: props.sessionID,
          workspace: envelope.workspace,
        })
        if (state.preflightPending) state.preflightRouteVersion += 1
        return
      }
      void replyPermission(props, originRoute, undefined, true, envelope.workspace)
      return
    }

    if (payload.type === "question.asked") {
      const props = payload.properties
      if (!matchesSessionExecutionOrigin(state, props.sessionID, envelope, allowPriorTrusted)) return
      recordObservedExecDir(state, props.sessionID, envelope, allowPriorTrusted)
      if (!state.authorizedSessions.has(props.sessionID) || isTeardownReady()) return
      if (
        allowPriorTrusted &&
        envelope.workspace !== undefined &&
        state.serverFixedWorkspace !== undefined &&
        envelope.workspace !== state.serverFixedWorkspace
      ) {
        const err = new Error(
          `Question ${props.id} from workspace ${envelope.workspace} cannot be routed on fixed-workspace server ${state.serverFixedWorkspace}`,
        )
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        void beginAbort("reply_failed")
        return
      }
      const sessionRoute = state.sessionRoutes.get(props.sessionID)
      const fallbackRoute: RouteKey | undefined =
        sessionRoute !== undefined &&
        state.serverFixedWorkspace !== undefined &&
        !isRoutablePreflightRoute(state, sessionRoute)
          ? { directory: sessionRoute.directory, workspace: state.serverFixedWorkspace }
          : sessionRoute
      const concreteDir = envelope.directory && envelope.directory !== "global" ? envelope.directory : undefined
      const originRoute: RouteKey | undefined =
        concreteDir !== undefined
          ? { directory: concreteDir, workspace: envelope.workspace }
          : envelope.workspace !== undefined
            ? {
                directory: sessionRoute?.workspace === envelope.workspace ? sessionRoute.directory : undefined,
                workspace: envelope.workspace,
              }
            : fallbackRoute
      if (originRoute !== undefined && isRoutablePreflightRoute(state, originRoute)) {
        recordPreflightRoute(state, originRoute)
      }
      if (deferReplies || state.preflightPending) {
        if (
          envelope.workspace !== undefined &&
          state.serverFixedWorkspace === undefined &&
          !state.sawNonFixedScopeHeader
        ) {
          state.preFixedExplicitWorkspaces.add(envelope.workspace)
        }
        deferredPreflightRequests.push({
          kind: "question",
          id: props.id,
          sessionID: props.sessionID,
          workspace: envelope.workspace,
        })
        if (state.preflightPending) state.preflightRouteVersion += 1
        return
      }
      void replyQuestion(props, originRoute, undefined, true, envelope.workspace)
      return
    }

    if (payload.type === "server.instance.disposed" || payload.type === "global.disposed") {
      if (!matchesWatchedDisposal(state, envelope, allowPriorTrusted)) return
      state.disposed = true
      const err = new Error("Server instance disposed before run completed")
      recordAndEmitError(state, err, safeFormatRunError(err), emit)
      reconsider(false)
    }
  }

  const applyDrainedEvent = (
    envelope: GlobalEvent,
    arrivedAtMs: number,
    eventSeq: number,
    queuedBeforeFixedDiscovery?: boolean,
  ): void => {
    if (enqueueDuringMoveConfirm(envelope, true, arrivedAtMs, eventSeq, queuedBeforeFixedDiscovery)) return
    const allowPriorTrusted = queuedBeforeFixedDiscovery === true
    const t: string = envelope.payload.type
    if (envelope.payload.type === "session.status") {
      recordObservedExecDir(state, envelope.payload.properties.sessionID, envelope, allowPriorTrusted)
      return
    }
    if (envelope.payload.type === "message.updated") {
      recordObservedExecDir(state, envelope.payload.properties.info.sessionID, envelope, allowPriorTrusted)
      return
    }
    if (envelope.payload.type === "message.part.delta") {
      recordObservedExecDir(state, envelope.payload.properties.sessionID, envelope, allowPriorTrusted)
      return
    }
    if (envelope.payload.type === "message.part.updated") {
      recordObservedExecDir(state, envelope.payload.properties.part.sessionID, envelope, allowPriorTrusted)
      return
    }
    if (envelope.payload.type === "session.error") {
      if (envelope.payload.properties.sessionID !== undefined) {
        recordObservedExecDir(state, envelope.payload.properties.sessionID, envelope, allowPriorTrusted)
      }
      return
    }
    if (
      t === "session.created" ||
      t === "session.updated" ||
      t === "session.next.moved" ||
      t === SessionTreeActivityEvent.Activity.type ||
      t === "permission.asked" ||
      t === "question.asked" ||
      t === "server.instance.disposed" ||
      t === "global.disposed"
    ) {
      processEvent(envelope, true, arrivedAtMs, eventSeq, queuedBeforeFixedDiscovery)
    }
  }

  // drainAndGoOnline
  const drainAndGoOnline = (): void => {
    if (state.terminated) return
    const buffered = state.buffer.splice(0)
    state.phase = "online"
    for (const item of buffered) {
      applyDrainedEvent(item.envelope, item.arrivedAtMs, item.eventSeq, item.queuedBeforeFixedDiscovery)
    }
  }

  // subscribeReadyStream
  const subscribeReadyStream = (): { readonly ready: Promise<void>; readonly streamTask: Promise<void> } => {
    let resolveReady!: () => void
    let rejectReady!: (err: unknown) => void
    let isReady = false
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    let closeActiveStream: (() => void) | undefined

    const onAbort = () => {
      closeActiveStream?.()
      if (!isReady) rejectReady(new Error("Preflight aborted before SSE connected"))
    }
    streamAbort.signal.addEventListener("abort", onAbort, { once: true })
    if (streamAbort.signal.aborted) onAbort()

    const armLiveness = () => {
      if (state.streamLivenessTimer !== undefined) {
        clearTimeout(state.streamLivenessTimer)
        state.streamLivenessTimer = undefined
      }
      if (state.terminated || streamAbort.signal.aborted) return
      state.streamLivenessTimer = setTimeout(() => {
        if (state.terminated) return
        state.streamLivenessTimer = undefined
        const err = new Error("Event stream stalled for 60s without heartbeat or event")
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        state.streamClosed = true
        streamAbort.abort()
        reconsider(false)
      }, STREAM_LIVENESS_TIMEOUT_MS)
      state.streamLivenessTimer.unref?.()
    }

    const guardedFetch: typeof globalThis.fetch = Object.assign(
      async (req: RequestInfo | URL, init?: RequestInit) => {
        if (state.terminated || streamAbort.signal.aborted) {
          throw abortReasonOf(streamAbort.signal, new DOMException("Aborted", "AbortError"))
        }
        const response = await input.sseFetch(req, init)
        const parsedSseScope = parseScopeHeader(response.headers)
        applyObservedScopeHeader(parsedSseScope)
        if (
          !response.ok ||
          response.status === 204 ||
          response.status === 205 ||
          !response.body ||
          state.terminated ||
          streamAbort.signal.aborted
        ) {
          if (response.body && !response.body.locked) {
            void response.body.cancel().catch(() => {})
          }
          if (state.terminated || streamAbort.signal.aborted) {
            throw abortReasonOf(streamAbort.signal, new DOMException("Aborted", "AbortError"))
          }
          try {
            return new Response(null, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            })
          } catch {
            throw new Error(`SSE failed: HTTP ${response.status || "error"}`)
          }
        }

        const upstream = response.body.getReader()
        let upstreamReleased = false
        let proxyCtrl: ReadableStreamDefaultController<Uint8Array> | undefined

        const releaseUpstream = () => {
          if (upstreamReleased) return
          upstreamReleased = true
          void upstream.cancel().catch(() => {})
          try {
            upstream.releaseLock()
          } catch {}
        }

        const closeStream = () => {
          releaseUpstream()
          try {
            proxyCtrl?.close()
          } catch {}
        }

        closeActiveStream = closeStream

        const yieldMacrotask = () =>
          new Promise<void>((resolve) => {
            if (streamAbort.signal.aborted) {
              resolve()
              return
            }
            let doneFlag = false
            const done = () => {
              if (doneFlag) return
              doneFlag = true
              clearTimeout(timer)
              streamAbort.signal.removeEventListener("abort", done)
              resolve()
            }
            const timer = setTimeout(done, 0)
            streamAbort.signal.addEventListener("abort", done, { once: true })
          })

        let readsSinceYield = 0
        let burstStartMs = performance.now()

        const proxyBody = new ReadableStream<Uint8Array>({
          start(ctrl) {
            proxyCtrl = ctrl
            if (state.terminated || streamAbort.signal.aborted) closeStream()
          },
          async pull(ctrl) {
            while (!upstreamReleased) {
              if (state.terminated || streamAbort.signal.aborted) {
                closeStream()
                return
              }
              if (
                readsSinceYield >= 32 ||
                (readsSinceYield > 0 && Math.max(0, performance.now() - burstStartMs) >= 8)
              ) {
                await yieldMacrotask()
                readsSinceYield = 0
                burstStartMs = performance.now()
                if (upstreamReleased) return
                if (state.terminated || streamAbort.signal.aborted) {
                  closeStream()
                  return
                }
              }
              readsSinceYield += 1
              try {
                const chunk = await upstream.read()
                if (chunk.done || upstreamReleased || state.terminated || streamAbort.signal.aborted) {
                  closeStream()
                  return
                }
                if (chunk.value.byteLength > 0) {
                  ctrl.enqueue(chunk.value)
                  return
                }
              } catch (err) {
                if (!upstreamReleased) {
                  try {
                    ctrl.error(err)
                  } catch {}
                  releaseUpstream()
                }
                return
              }
            }
          },
          cancel() {
            closeStream()
          },
        })

        return new Response(proxyBody, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      },
      { preconnect: input.sseFetch.preconnect },
    )

    const onSseError = (err: unknown) => {
      if (!isReady) {
        rejectReady(err)
        return
      }
      if (state.terminated || streamAbort.signal.aborted) return
      recordAndEmitError(state, err, safeFormatRunError(err), emit)
      state.streamClosed = true
      reconsider(false)
    }

    const task = (async () => {
      try {
        const sub = await input.client.global.event({
          signal: streamAbort.signal,
          sseMaxRetryAttempts: 1,
          onSseError,
          fetch: guardedFetch,
        })
        armLiveness()
        for await (const raw of sub.stream) {
          if (state.terminated || streamAbort.signal.aborted) break
          armLiveness()
          const frame: IncomingGlobalFrame = raw
          const eventType: string | undefined = frame.payload?.type
          if (eventType === "server.connected") {
            if (!isReady) {
              isReady = true
              resolveReady()
            }
            continue
          }
          if (eventType === "server.heartbeat") continue
          if (typeof eventType !== "string") continue
          if (eventType === SessionTreeActivityEvent.Activity.type && frame.workspace !== undefined) continue
          const eventSeq = ++state.nextEventSeq
          const arrivedAtMs = performance.now()
          if (state.phase === "buffering") {
            if (state.buffer.length >= MAX_BUFFER_SIZE) {
              const err = new Error("Preflight event buffer exceeded 10,000 events")
              recordAndEmitError(state, err, safeFormatRunError(err), emit)
              state.bufferOverflow = true
              reconsider(false)
              break
            }
            state.buffer.push({
              envelope: raw,
              eventSeq,
              arrivedAtMs,
              queuedBeforeFixedDiscovery: state.serverFixedWorkspace === undefined,
            })
            continue
          }
          processEvent(raw, false, arrivedAtMs, eventSeq)
        }
      } catch (err) {
        if (!isReady) {
          rejectReady(err)
          return
        }
        if (!state.terminated && !streamAbort.signal.aborted) {
          recordAndEmitError(state, err, safeFormatRunError(err), emit)
          state.streamClosed = true
          reconsider(false)
        }
      } finally {
        closeActiveStream?.()
        streamAbort.signal.removeEventListener("abort", onAbort)
        if (state.streamLivenessTimer !== undefined) {
          clearTimeout(state.streamLivenessTimer)
          state.streamLivenessTimer = undefined
        }
        if (!isReady) {
          rejectReady(new Error("Event stream closed before server.connected"))
          return
        }
        if (!state.terminated && !streamAbort.signal.aborted) {
          state.streamClosed = true
          const nextDecision = evaluateRunLoop(snapshotRunLoopInput(state))
          if (nextDecision !== "finish_clean" && !state.aborting && !state.errorRendered) {
            const err = new Error("Event stream closed before run completed")
            recordAndEmitError(state, err, safeFormatRunError(err), emit)
          }
          reconsider(false)
        }
      }
    })()

    return { ready, streamTask: task }
  }

  const assertDeferredPreflightRequestsRoutable = (): void => {
    if (state.serverFixedWorkspace === undefined) return
    for (const req of deferredPreflightRequests) {
      if (
        state.authorizedSessions.has(req.sessionID) &&
        req.workspace !== undefined &&
        req.workspace !== state.serverFixedWorkspace
      ) {
        const label = req.kind === "permission" ? "Permission" : "Question"
        throw new Error(
          `${label} ${req.id} from workspace ${req.workspace} cannot be routed on fixed-workspace server ${state.serverFixedWorkspace}`,
        )
      }
    }
  }

  const reconcilePending = async (): Promise<boolean> => {
    while (state.activeMoveConfirm !== undefined) {
      await Promise.allSettled([state.activeMoveConfirm.promise])
      if (state.terminated || state.aborting || streamAbort.signal.aborted) return false
    }
    assertDeferredPreflightRequestsRoutable()
    ensureFixedWorkspacePreflightRoute()
    for (const sid of state.authorizedSessions) {
      const route = state.sessionRoutes.get(sid)
      if (route !== undefined && isRoutablePreflightRoute(state, route)) recordPreflightRoute(state, route)
      const observed = state.observedExecDirsBySession.get(sid)
      if (observed !== undefined) {
        for (const obs of observed.values()) {
          if (isRoutablePreflightRoute(state, obs)) recordPreflightRoute(state, obs)
        }
      }
    }
    state.reconciledBothScopes.clear()
    let hasIncompleteHeaderEvidence = false
    let usedLegacyHeaderlessFallback = false
    let invalidatedByFixedWorkspace = false
    const routes = [...state.preflightRoutes.values()].filter((r) => isRoutablePreflightRoute(state, r))
    const routeVerAtScanStart = state.preflightRouteVersion
    const unconfirmedMismatchWorkspaces = new Set<string>()

    const pendingPerms: Array<{
      readonly item: PermissionRequest
      readonly route: RouteKey
      readonly scope: string
      readonly confirmed: boolean
    }> = []
    const pendingQuestions: Array<{
      readonly item: QuestionRequest
      readonly route: RouteKey
      readonly scope: string
      readonly confirmed: boolean
    }> = []

    for (const route of routes) {
      if (state.terminated || state.aborting || streamAbort.signal.aborted) return false
      if (!isRoutablePreflightRoute(state, route)) {
        invalidatedByFixedWorkspace = true
        continue
      }

      let permData: PermissionRequest[]
      let permHeaderScope: string | undefined
      const permAbort = new AbortController()
      const permSignal = AbortSignal.any([streamAbort.signal, permAbort.signal])
      try {
        const permRes = await input.client.permission.list(
          { directory: route.directory, workspace: route.workspace },
          { throwOnError: true, signal: permSignal, parseAs: "json", fetch: observedHttpFetch },
        )
        if (streamAbort.signal.aborted) throw abortReasonOf(streamAbort.signal, new DOMException("Aborted", "AbortError"))
        const permErr = "error" in permRes ? permRes.error : undefined
        if (permErr !== undefined || (permRes.response !== undefined && !permRes.response.ok)) {
          throw extractSdkError(permErr, permRes.response)
        }
        if (!isValidPendingList(permRes.data)) throw new Error("Invalid permission.list response")
        permData = permRes.data
        if (!applyObservedScopeHeader(parseScopeHeader(permRes.response?.headers))) return false
        permHeaderScope = learnServerScope(state, route, permRes.response?.headers)
        if (
          route.workspace !== undefined &&
          permHeaderScope !== undefined &&
          permHeaderScope !== JSON.stringify(["ws", route.workspace])
        ) {
          if (state.confirmedWorkspaces.has(route.workspace)) {
            throw new Error(
              `Preflight permission.list for confirmed workspace ${route.workspace} resolved to conflicting scope ${permHeaderScope}`,
            )
          }
          unconfirmedMismatchWorkspaces.add(route.workspace)
        }
      } catch (err) {
        if (streamAbort.signal.aborted) throw abortReasonOf(streamAbort.signal, new DOMException("Aborted", "AbortError"))
        throw err
      } finally {
        permAbort.abort()
      }

      if (permHeaderScope !== undefined) state.observedPreflightScopes.add(permHeaderScope)
      if (!isRoutablePreflightRoute(state, route)) {
        invalidatedByFixedWorkspace = true
        break
      }

      let qData: QuestionRequest[]
      let qHeaderScope: string | undefined
      const qAbort = new AbortController()
      const qSignal = AbortSignal.any([streamAbort.signal, qAbort.signal])
      try {
        const qRes = await input.client.question.list(
          { directory: route.directory, workspace: route.workspace },
          { throwOnError: true, signal: qSignal, parseAs: "json", fetch: observedHttpFetch },
        )
        if (streamAbort.signal.aborted) throw abortReasonOf(streamAbort.signal, new DOMException("Aborted", "AbortError"))
        const qErr = "error" in qRes ? qRes.error : undefined
        if (qErr !== undefined || (qRes.response !== undefined && !qRes.response.ok)) {
          throw extractSdkError(qErr, qRes.response)
        }
        if (!isValidPendingList(qRes.data)) throw new Error("Invalid question.list response")
        qData = qRes.data
        if (!applyObservedScopeHeader(parseScopeHeader(qRes.response?.headers))) return false
        qHeaderScope = learnServerScope(state, route, qRes.response?.headers)
        if (
          route.workspace !== undefined &&
          qHeaderScope !== undefined &&
          qHeaderScope !== JSON.stringify(["ws", route.workspace])
        ) {
          if (state.confirmedWorkspaces.has(route.workspace)) {
            throw new Error(
              `Preflight question.list for confirmed workspace ${route.workspace} resolved to conflicting scope ${qHeaderScope}`,
            )
          }
          unconfirmedMismatchWorkspaces.add(route.workspace)
        }
      } catch (err) {
        if (streamAbort.signal.aborted) throw abortReasonOf(streamAbort.signal, new DOMException("Aborted", "AbortError"))
        throw err
      } finally {
        qAbort.abort()
      }

      if (qHeaderScope !== undefined) state.observedPreflightScopes.add(qHeaderScope)
      if (!isRoutablePreflightRoute(state, route)) {
        invalidatedByFixedWorkspace = true
        break
      }

      if (permHeaderScope !== undefined && qHeaderScope !== undefined) {
        for (const item of permData) {
          if (state.authorizedSessions.has(item.sessionID)) {
            pendingPerms.push({ item, route, scope: permHeaderScope, confirmed: true })
          }
        }
        for (const item of qData) {
          if (state.authorizedSessions.has(item.sessionID)) {
            pendingQuestions.push({ item, route, scope: qHeaderScope, confirmed: true })
          }
        }
        if (permHeaderScope === qHeaderScope) {
          state.reconciledBothScopes.add(permHeaderScope)
          continue
        }
        for (const s of [permHeaderScope, qHeaderScope]) {
          if (state.reconciledBothScopes.has(s)) continue
          const concrete = concreteRouteFromScope(s, route.directory)
          if (concrete !== undefined) recordPreflightRoute(state, concrete)
        }
        continue
      }

      if (state.sawAnyScopeHeader) {
        hasIncompleteHeaderEvidence = true
        const valid = permHeaderScope ?? qHeaderScope
        if (valid !== undefined && !state.reconciledBothScopes.has(valid)) {
          const concrete = concreteRouteFromScope(valid, route.directory)
          if (concrete !== undefined) recordPreflightRoute(state, concrete)
        }
        continue
      }

      usedLegacyHeaderlessFallback = true
      const legacyScope = replyScopeKey(route)
      for (const item of permData) {
        if (state.authorizedSessions.has(item.sessionID)) {
          pendingPerms.push({ item, route, scope: legacyScope, confirmed: false })
        }
      }
      for (const item of qData) {
        if (state.authorizedSessions.has(item.sessionID)) {
          pendingQuestions.push({ item, route, scope: legacyScope, confirmed: false })
        }
      }
      state.reconciledBothScopes.add(legacyScope)
    }

    for (const ws of unconfirmedMismatchWorkspaces) {
      if (state.confirmedWorkspaces.has(ws)) {
        throw new Error(`Preflight scan for newly confirmed workspace ${ws} observed a conflicting scope`)
      }
    }

    const missingScopes = [...state.observedPreflightScopes].filter((s) => !state.reconciledBothScopes.has(s))
    for (const s of missingScopes) {
      const concrete = concreteRouteFromScope(s)
      if (concrete !== undefined && isRoutablePreflightRoute(state, concrete)) recordPreflightRoute(state, concrete)
    }

    if (
      hasIncompleteHeaderEvidence ||
      invalidatedByFixedWorkspace ||
      (state.sawAnyScopeHeader && usedLegacyHeaderlessFallback) ||
      missingScopes.length > 0 ||
      state.activeMoveConfirm !== undefined ||
      state.replayingMoveConfirmations > 0 ||
      state.preflightRouteVersion !== routeVerAtScanStart
    ) {
      return false
    }

    if (state.terminated || state.aborting || streamAbort.signal.aborted) return false
    assertDeferredPreflightRequestsRoutable()
    if (state.serverFixedWorkspace === undefined) {
      for (const req of deferredPreflightRequests) {
        if (!state.authorizedSessions.has(req.sessionID) || req.workspace === undefined) continue
        const expectedWsScope = JSON.stringify(["ws", req.workspace])
        if (!state.reconciledBothScopes.has(expectedWsScope)) {
          throw new Error(
            `Preflight ${req.kind} ${req.id} for explicit workspace ${req.workspace} was not reconciled in scope ${expectedWsScope}`,
          )
        }
      }
    }
    for (const entry of pendingPerms) {
      if (
        entry.route.workspace !== undefined &&
        (state.confirmedWorkspaces.has(entry.route.workspace) ||
          (state.serverFixedWorkspace === undefined && entry.confirmed)) &&
        entry.scope !== JSON.stringify(["ws", entry.route.workspace])
      ) {
        throw new Error(
          `Preflight permission ${entry.item.id} for workspace ${entry.route.workspace} resolved to conflicting scope ${entry.scope}`,
        )
      }
      if (state.notFoundPermissionRoutes.has(replyNotFoundKey(entry.item.id, entry.item.sessionID, entry.scope))) {
        throw new Error(`Permission ${entry.item.id} returned 404 on reply but remains pending in scope ${entry.scope}`)
      }
    }
    for (const entry of pendingQuestions) {
      if (
        entry.route.workspace !== undefined &&
        (state.confirmedWorkspaces.has(entry.route.workspace) ||
          (state.serverFixedWorkspace === undefined && entry.confirmed)) &&
        entry.scope !== JSON.stringify(["ws", entry.route.workspace])
      ) {
        throw new Error(
          `Preflight question ${entry.item.id} for workspace ${entry.route.workspace} resolved to conflicting scope ${entry.scope}`,
        )
      }
      if (state.notFoundQuestionRoutes.has(replyNotFoundKey(entry.item.id, entry.item.sessionID, entry.scope))) {
        throw new Error(`Question ${entry.item.id} returned 404 on reject but remains pending in scope ${entry.scope}`)
      }
    }
    // Group ALL authorized deferred preflight requests by (kind, sessionID, id) before preparing
    // either reply list so conflicting explicit workspaces fail closed even if a request disappeared
    // from both pending lists before this scan.
    const deferredWorkspacesByReq = new Map<string, Set<string>>()
    for (const req of deferredPreflightRequests) {
      if (!state.authorizedSessions.has(req.sessionID) || req.workspace === undefined) continue
      const key = JSON.stringify([req.kind, req.sessionID, req.id])
      let wsSet = deferredWorkspacesByReq.get(key)
      if (wsSet === undefined) {
        wsSet = new Set<string>()
        deferredWorkspacesByReq.set(key, wsSet)
      }
      wsSet.add(req.workspace)
      if (wsSet.size > 1) {
        throw new Error(
          `Preflight ${req.kind} ${req.id} received conflicting deferred explicit workspaces ${[...wsSet].join(", ")}`,
        )
      }
    }
    const preparedPerms: Array<{
      readonly entry: (typeof pendingPerms)[number]
      readonly deferredExplicitWs: string | undefined
    }> = []
    for (const entry of pendingPerms) {
      const deferredWorkspaces = deferredWorkspacesByReq.get(
        JSON.stringify(["permission", entry.item.sessionID, entry.item.id]),
      )
      const deferredExplicitWs =
        deferredWorkspaces !== undefined && deferredWorkspaces.size === 1 ? [...deferredWorkspaces][0] : undefined
      if (
        deferredExplicitWs !== undefined &&
        state.serverFixedWorkspace === undefined &&
        ((entry.route.workspace !== undefined && entry.route.workspace !== deferredExplicitWs) ||
          entry.scope !== JSON.stringify(["ws", deferredExplicitWs]))
      ) {
        throw new Error(
          `Preflight permission ${entry.item.id} with explicit workspace ${deferredExplicitWs} conflicts with route ${entry.route.workspace ?? entry.scope}`,
        )
      }
      preparedPerms.push({ entry, deferredExplicitWs })
    }
    const preparedQuestions: Array<{
      readonly entry: (typeof pendingQuestions)[number]
      readonly deferredExplicitWs: string | undefined
    }> = []
    for (const entry of pendingQuestions) {
      const deferredWorkspaces = deferredWorkspacesByReq.get(
        JSON.stringify(["question", entry.item.sessionID, entry.item.id]),
      )
      const deferredExplicitWs =
        deferredWorkspaces !== undefined && deferredWorkspaces.size === 1 ? [...deferredWorkspaces][0] : undefined
      if (
        deferredExplicitWs !== undefined &&
        state.serverFixedWorkspace === undefined &&
        ((entry.route.workspace !== undefined && entry.route.workspace !== deferredExplicitWs) ||
          entry.scope !== JSON.stringify(["ws", deferredExplicitWs]))
      ) {
        throw new Error(
          `Preflight question ${entry.item.id} with explicit workspace ${deferredExplicitWs} conflicts with route ${entry.route.workspace ?? entry.scope}`,
        )
      }
      preparedQuestions.push({ entry, deferredExplicitWs })
    }
    for (const { entry, deferredExplicitWs } of preparedPerms) {
      if (state.terminated || state.aborting || streamAbort.signal.aborted) return false
      void replyPermission(entry.item, entry.route, entry.confirmed ? entry.scope : undefined, false, deferredExplicitWs)
    }
    for (const { entry, deferredExplicitWs } of preparedQuestions) {
      if (state.terminated || state.aborting || streamAbort.signal.aborted) return false
      void replyQuestion(entry.item, entry.route, entry.confirmed ? entry.scope : undefined, false, deferredExplicitWs)
    }

    let round = 0
    while (
      state.pendingReplyTasks.size > 0 &&
      !state.terminated &&
      !state.aborting &&
      !streamAbort.signal.aborted &&
      round < MAX_REPLY_BARRIER_ROUNDS
    ) {
      round += 1
      await Promise.allSettled([...state.pendingReplyTasks])
    }
    if (
      !state.terminated &&
      !state.aborting &&
      !streamAbort.signal.aborted &&
      (state.pendingReplyTasks.size > 0 || state.pendingReplyKeys.size > 0)
    ) {
      throw new Error("Preflight pending reply barrier did not drain within 32 rounds")
    }
    assertDeferredPreflightRequestsRoutable()
    return true
  }

  // submitRequest
  const submitRequest = async (resolvedInput: NonInteractiveInput): Promise<void> => {
    const submitAbort = new AbortController()
    const submitSignal = AbortSignal.any([streamAbort.signal, submitAbort.signal])
    let failureOwned = false

    const failSubmit = (rawError: unknown) => {
      if (failureOwned || state.terminated) return
      failureOwned = true
      if (httpFailedHeadersAt === undefined) httpFailedHeadersAt = performance.now()
      state.httpSubmitFailed = true
      state.httpFailed = true
      isTeardownReady()
      recordAndEmitError(state, rawError, safeFormatRunError(rawError), emit)
      if (queuedAdmissionAndZeroState().admitted && !state.httpGraceExpired && state.httpGraceTimer === undefined) {
        const elapsed = Math.max(0, performance.now() - httpFailedHeadersAt)
        const remaining = Math.max(0, HTTP_GRACE_MS - elapsed)
        if (remaining === 0) {
          state.httpGraceExpired = true
          isTeardownReady()
        }
        if (remaining > 0) {
          state.httpGraceTimer = setTimeout(() => {
            if (state.terminated) return
            state.httpGraceTimer = undefined
            state.httpGraceExpired = true
            isTeardownReady()
            reconsider(false)
          }, Math.ceil(remaining))
        }
      }
      resumeHeldMoveQueue()
      reconsider(false)
    }

    const submitFetch: typeof globalThis.fetch = Object.assign(
      async (reqInput: RequestInfo | URL, init?: RequestInit) => {
        const response = await observedHttpFetch(reqInput, init)
        if (response.ok) return response
        if (!state.terminated) {
          if (httpFailedHeadersAt === undefined) httpFailedHeadersAt = performance.now()
          state.httpSubmitFailed = true
          reconsider(false)
        }
        if (response.status < 200 || response.status > 599) {
          if (response.body && !response.body.locked) {
            void response.body.cancel().catch(() => {})
          }
          throw new Error(`HTTP ${response.status || "error"}`)
        }
        const capturedText = await readBoundedErrorBody(response.body, submitSignal, HTTP_GRACE_MS)
        const headers = new Headers(response.headers)
        headers.delete("content-encoding")
        headers.delete("content-length")
        const isNullBodyStatus =
          response.status === 101 ||
          response.status === 103 ||
          response.status === 204 ||
          response.status === 205 ||
          response.status === 304
        const bodyInit = isNullBodyStatus || capturedText.length === 0 ? null : capturedText
        return new Response(bodyInit, { status: response.status, statusText: response.statusText, headers })
      },
      { preconnect: observedHttpFetch.preconnect },
    )

    try {
      const res =
        resolvedInput.command !== undefined
          ? await input.client.session.command(
              {
                sessionID: state.selectedSessionID,
                messageID: state.requestMessageID,
                command: resolvedInput.command,
                arguments: resolvedInput.arguments ?? "",
                agent: resolvedInput.agent,
                model: resolvedInput.commandModel,
                variant: resolvedInput.variant,
                parts: resolvedInput.fileParts ? resolvedInput.fileParts.map((p) => ({ ...p })) : undefined,
              },
              { signal: submitSignal, redirect: "manual", parseAs: "json", fetch: submitFetch },
            )
          : await input.client.session.prompt(
              {
                sessionID: state.selectedSessionID,
                messageID: state.requestMessageID,
                agent: resolvedInput.agent,
                model: resolvedInput.model ? { ...resolvedInput.model } : undefined,
                variant: resolvedInput.variant,
                parts: resolvedInput.parts.map((p) => ({ ...p })),
              },
              { signal: submitSignal, redirect: "manual", parseAs: "json", fetch: submitFetch },
            )

      if (state.terminated) return
      if (res.error !== undefined || (res.response !== undefined && !res.response.ok)) {
        failSubmit(extractSdkError(res.error, res.response))
        return
      }
      if (!applyObservedScopeHeader(parseScopeHeader(res.response?.headers))) return
      const settledAtMs = performance.now()
      if (state.activeMoveConfirm !== undefined || state.replayingMoveConfirmations > 0) {
        state.moveConfirmQueue.push({ _tag: "http_settled", queuedAtMs: settledAtMs })
        return
      }
      applyHttpSettled(settledAtMs)
    } catch (err) {
      if (state.terminated) return
      failSubmit(extractSdkError(err, undefined))
    } finally {
      submitAbort.abort()
    }
  }

  state.preflightTimer = setTimeout(() => {
    if (state.terminated) return
    state.preflightTimer = undefined
    const err = new Error("Preflight timed out after 30s")
    recordAndEmitError(state, err, safeFormatRunError(err), emit)
    state.preflightFailed = true
    streamAbort.abort()
    reconsider(false)
  }, PREFLIGHT_TIMEOUT_MS)

  const applyBootstrapScopeState = (info: {
    readonly sawScopeHeader?: boolean
    readonly sawNonFixedScopeHeader?: boolean
    readonly serverFixedWorkspace?: string
  }): void => {
    if (info.sawScopeHeader) markScopeHeaderSeen(state)
    if (info.serverFixedWorkspace !== undefined) {
      const parsed: ParsedScopeHeader = {
        kind: "valid",
        scope: JSON.stringify(["ws", info.serverFixedWorkspace]),
        fixedWorkspace: info.serverFixedWorkspace,
      }
      const conflict = findFixedWorkspaceConflict(state, parsed)
      if (conflict !== undefined) throw new Error(conflict)
      recordParsedScopeFixedState(state, parsed)
      ensureFixedWorkspacePreflightRoute()
    }
    if (info.sawNonFixedScopeHeader === true) {
      if (state.serverFixedWorkspace !== undefined) {
        throw new Error(`Non-fixed scope header conflicts with established fixed workspace ${state.serverFixedWorkspace}`)
      }
      state.sawNonFixedScopeHeader = true
    }
  }

  const preflightPromise = (async () => {
    try {
      if (initialScopeConflict !== undefined) {
        throw new Error(initialScopeConflict)
      }
      const agentResolution = await resolveAgent(input, observedHttpFetch, streamAbort.signal)
      applyBootstrapScopeState(agentResolution)
      const resolvedAgent = agentResolution.agent

      const shareHeader = await shareNonInteractive(input, observedHttpFetch, streamAbort.signal)
      applyBootstrapScopeState(shareHeader)
      if (shareHeader.valid !== undefined) {
        const parsedShare: ParsedScopeHeader = { kind: "valid", ...shareHeader.valid }
        const shareConflict = findFixedWorkspaceConflict(state, parsedShare)
        if (shareConflict !== undefined) throw new Error(shareConflict)
        recordParsedScopeFixedState(state, parsedShare)
        recordTrustedWorkspace(state, state.selectedSessionID, workspaceFromScope(shareHeader.valid.scope))
        state.observedPreflightScopes.add(shareHeader.valid.scope)
        if (
          input.initialRoute.workspace === undefined &&
          shareHeader.valid.scope !== replyScopeKey(input.initialRoute)
        ) {
          state.aliasRouteKeys.add(routeCacheKey(input.initialRoute))
        }
        const concrete = concreteRouteFromScope(shareHeader.valid.scope, input.initialRoute.directory)
        if (concrete !== undefined && isRoutablePreflightRoute(state, concrete)) {
          recordPreflightRoute(state, concrete)
        }
      }

      const conn = subscribeReadyStream()
      streamTask = conn.streamTask
      await conn.ready

      const root = await resolveWatchRoot(
        input.client,
        input.sessionID,
        input.initialRoute,
        observedHttpFetch,
        streamAbort.signal,
      )
      state.watchRootID = root.watchRootID
      state.ancestorChain = root.ancestorChain
      state.isCyclicAncestry = root.isCyclicAncestry
      applyBootstrapScopeState(root)
      recordTrustedWorkspace(state, state.selectedSessionID, input.initialRoute.workspace)
      for (const [sid, route] of root.ancestorRoutes.entries()) {
        state.watchedSessions.add(sid)
        setSessionRoute(state, sid, route)
      }
      for (const extra of root.extraPreflightRoutes) {
        recordTrustedWorkspace(state, state.selectedSessionID, extra.workspace)
        if (isRoutablePreflightRoute(state, extra)) recordPreflightRoute(state, extra)
      }
      for (const headerScope of root.observedHeaderScopes) {
        recordTrustedWorkspace(state, state.selectedSessionID, workspaceFromScope(headerScope))
        state.observedPreflightScopes.add(headerScope)
        if (input.initialRoute.workspace === undefined && headerScope !== replyScopeKey(input.initialRoute)) {
          state.aliasRouteKeys.add(routeCacheKey(input.initialRoute))
        }
      }

      await hydrateTree(
        input.client,
        state,
        root.ancestorParents,
        observedHttpFetch,
        streamAbort.signal,
        input.initialRoute,
      )
      drainAndGoOnline()

      let guardRound = 0
      while (true) {
        const routeVerBefore = state.preflightRouteVersion
        const reconciled = await reconcilePending()
        if (state.terminated || state.aborting || streamAbort.signal.aborted) {
          state.preflightPending = false
          deferredPreflightRequests.length = 0
          state.unconfirmedNotFoundPermissions.clear()
          state.unconfirmedNotFoundQuestions.clear()
          break
        }
        if (
          reconciled &&
          state.pendingReplyTasks.size === 0 &&
          state.pendingReplyKeys.size === 0 &&
          state.activeMoveConfirm === undefined &&
          state.replayingMoveConfirmations === 0 &&
          state.preflightRouteVersion === routeVerBefore
        ) {
          if (state.serverFixedWorkspace === undefined && !state.sawNonFixedScopeHeader) {
            for (const req of deferredPreflightRequests) {
              if (req.workspace !== undefined && state.authorizedSessions.has(req.sessionID)) {
                state.preFixedExplicitWorkspaces.add(req.workspace)
              }
            }
          }
          state.preflightPending = false
          deferredPreflightRequests.length = 0
          if (state.preflightTimer !== undefined) {
            clearTimeout(state.preflightTimer)
            state.preflightTimer = undefined
          }
          state.admissionWaitTimer = setTimeout(() => {
            if (state.terminated) return
            state.admissionWaitTimer = undefined
            const err = new Error("Timed out waiting 30s for request admission on event stream")
            recordAndEmitError(state, err, safeFormatRunError(err), emit)
            state.admissionTimedOut = true
            reconsider(false)
          }, admissionTimeoutMs)
          state.submitTask = submitRequest({ ...input, agent: resolvedAgent })
          break
        }
        guardRound += 1
        if (guardRound >= MAX_PREFLIGHT_ROUNDS) {
          throw new Error("Preflight pending replies or routes did not stabilize before submission")
        }
      }
    } catch (err) {
      state.preflightPending = false
      state.unconfirmedNotFoundPermissions.clear()
      state.unconfirmedNotFoundQuestions.clear()
      if (!state.terminated) {
        recordAndEmitError(state, err, safeFormatRunError(err), emit)
        state.preflightFailed = true
        reconsider(false)
      }
    }
  })()

  const emitFinalDiagnostic = (
    message: string,
    forceStderrWhenAlreadyRendered: boolean,
    rawError?: unknown,
  ) => {
    if (!state.errorRendered) {
      recordAndEmitError(state, rawError ?? new Error(message), message, emit)
      return
    }
    state.error = state.error ? state.error + EOL + message : message
    if (forceStderrWhenAlreadyRendered) UI.error(message)
  }

  try {
    await Promise.race([preflightPromise, loopDone])
    await loopDone
    if (state.decision === "finish_abandoned") {
      const seconds = Math.round(state.ceilingMs / 1000)
      const message =
        state.abortPostConfirmed && state.treeActive === 0
          ? `Gave up waiting for agents still running after ${seconds}s; their work was stopped and any partial result dropped.`
          : `Gave up waiting for agents still running after ${seconds}s; server abort was not confirmed and work may still be running.`
      emitFinalDiagnostic(message, input.format !== "json" || !(state.abortPostConfirmed && state.treeActive === 0), {
        name: "AgentWaitCeiling",
        data: { message },
      })
      process.exitCode = 1
    }
    if (state.decision === "finish_error") {
      if (state.aborting && state.abortReason === "reply_failed" && !state.abortPostConfirmed) {
        emitFinalDiagnostic("Server abort was not confirmed; execution may still be running", true)
      }
      process.exitCode = 1
    }
  } finally {
    clearRuntimeTimers(state)
    streamAbort.abort()
    const managedTasks: Promise<unknown>[] = [preflightPromise, loopDone]
    if (streamTask !== undefined) managedTasks.push(streamTask)
    if (state.submitTask !== undefined) managedTasks.push(state.submitTask)
    if (state.abortTask !== undefined) managedTasks.push(state.abortTask)
    for (const pending of state.pendingReplyTasks) managedTasks.push(pending)
    if (state.activeMoveConfirm !== undefined) {
      state.activeMoveConfirm.abort.abort()
      managedTasks.push(state.activeMoveConfirm.promise)
    }
    const unsettledPrefetches = [...state.inFlightMovePrefetches]
    abortAllMovePrefetches()
    for (const handle of unsettledPrefetches) {
      managedTasks.push(handle.promise)
    }
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const grace = new Promise<void>((resolve) => {
      graceTimer = setTimeout(resolve, CLEANUP_GRACE_MS)
      graceTimer.unref?.()
    })
    await Promise.race([Promise.allSettled(managedTasks), grace]).finally(() => {
      if (graceTimer !== undefined) clearTimeout(graceTimer)
    })
  }
}
