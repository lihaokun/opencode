import { describe, expect, test } from "bun:test"
import FastCheck from "fast-check"
import { createOpencodeClient, type GlobalEvent, type OpencodeClient } from "@opencode-ai/sdk/v2"
import {
  DEFAULT_CEILING_MS,
  MAX_TIMER_DELAY_MS,
  type NonInteractiveInput,
  type NonInteractiveState,
  type RunLoopInput,
  armCeilingTimer,
  concreteRouteFromScope,
  encodeExpectedScopeHeader,
  evaluateRunLoop,
  executeNonInteractive,
  extractSdkError,
  learnServerScope,
  matchesWatchedDisposal,
  parseCeilingMs,
  parseScopeHeader,
  readBoundedErrorBody,
  recordObservedExecDir,
  replyHandledKey,
  replyNotFoundKey,
  replyScopeKey,
  resolveEffectiveScope,
  safeFormatRunError,
  selectNonInteractiveSession,
  serializeRunError,
  shareNonInteractive,
  shouldArmBusyIdleMismatch,
  shouldArmCeiling,
  transportRouteForReply,
} from "@/cli/cmd/run/non-interactive"
import { EXPECTED_SCOPE_HEADER, SCOPE_HEADER, encodeScopeHeader } from "@/server/shared/scope-header"

function asFetch(fn: () => Promise<Response>): typeof globalThis.fetch {
  return Object.assign(fn, { preconnect: () => {} }) as unknown as typeof globalThis.fetch
}

function makeBaseRunLoopInput(overrides?: Partial<RunLoopInput>): RunLoopInput {
  return {
    phase: "online",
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
    httpFailed: false,
    httpSettled: true,
    httpGraceExpired: false,
    requestAdmittedOnStream: true,
    selectedIdle: false,
    selectedBusy: false,
    treeActive: 1,
    pendingReplies: 0,
    hasError: false,
    ...overrides,
  }
}

function makeEventStream(initial: ReadonlyArray<Record<string, unknown>>): {
  readonly push: (frame: Record<string, unknown>) => void
  readonly close: () => void
  readonly iterable: (signal?: AbortSignal) => AsyncIterable<GlobalEvent>
} {
  const queue: Array<Record<string, unknown>> = [...initial]
  let closed = false
  let notify: (() => void) | undefined

  const wake = () => {
    const fn = notify
    notify = undefined
    fn?.()
  }

  return {
    push(frame) {
      if (closed) return
      queue.push(frame)
      wake()
    },
    close() {
      if (closed) return
      closed = true
      wake()
    },
    iterable(signal?: AbortSignal) {
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            closed = true
            wake()
          },
          { once: true },
        )
      }
      return {
        async *[Symbol.asyncIterator]() {
          while (true) {
            if (queue.length > 0) {
              yield queue.shift() as unknown as GlobalEvent
              continue
            }
            if (closed || signal?.aborted) return
            await new Promise<void>((resolve) => {
              notify = resolve
            })
          }
        },
      }
    },
  }
}

function makeMockClient(
  events: ReturnType<typeof makeEventStream>,
  defaultScopeHeader: string,
  overrides?: {
    readonly onPromptAsync?: (input: Record<string, unknown>) => Promise<unknown>
    readonly onAbort?: (input: Record<string, unknown>) => Promise<unknown>
    readonly onSessionGet?: (input: Record<string, unknown>, opts?: { readonly fetch?: typeof globalThis.fetch }) => Promise<unknown>
    readonly onSessionList?: (input: Record<string, unknown>) => Promise<unknown>
    readonly onPermissionList?: (input: Record<string, unknown>, opts?: { readonly headers?: Record<string, string> }) => Promise<unknown>
    readonly onPermissionReply?: (input: Record<string, unknown>, opts?: { readonly headers?: Record<string, string> }) => Promise<unknown>
    readonly onQuestionList?: (input: Record<string, unknown>, opts?: { readonly headers?: Record<string, string> }) => Promise<unknown>
    readonly onQuestionReject?: (input: Record<string, unknown>, opts?: { readonly headers?: Record<string, string> }) => Promise<unknown>
  },
): OpencodeClient {
  const defaultRes = () =>
    new Response("[]", {
      status: 200,
      ...(defaultScopeHeader.length > 0 ? { headers: { [SCOPE_HEADER]: defaultScopeHeader } } : {}),
    })
  return {
    global: {
      event: async (opts?: { readonly signal?: AbortSignal }) => ({
        stream: events.iterable(opts?.signal),
      }),
    },
    config: {
      get: async () => ({ data: {}, error: undefined }),
    },
    session: {
      prompt: async (input: Record<string, unknown>) =>
        overrides?.onPromptAsync ? overrides.onPromptAsync(input) : { data: undefined, error: undefined },
      promptAsync: async (input: Record<string, unknown>) =>
        overrides?.onPromptAsync ? overrides.onPromptAsync(input) : { data: undefined, error: undefined },
      abort: async (input: Record<string, unknown>) =>
        overrides?.onAbort ? overrides.onAbort(input) : { data: true, error: undefined },
      get: async (input: Record<string, unknown>, opts?: { readonly fetch?: typeof globalThis.fetch }) =>
        overrides?.onSessionGet
          ? overrides.onSessionGet(input, opts)
          : {
              data: { id: input.sessionID, directory: "/repo" },
              error: undefined,
              response: defaultRes(),
            },
      list: async (input: Record<string, unknown>) =>
        overrides?.onSessionList ? overrides.onSessionList(input) : { data: [], error: undefined, response: defaultRes() },
      children: async () => ({ data: [], error: undefined, response: defaultRes() }),
      command: async () => ({ data: undefined, error: undefined }),
      share: async () => ({ data: { share: { url: "https://example.invalid/s" } }, error: undefined }),
    },
    permission: {
      list: async (input: Record<string, unknown>, opts?: { readonly headers?: Record<string, string> }) =>
        overrides?.onPermissionList
          ? overrides.onPermissionList(input, opts)
          : { data: [], error: undefined, response: defaultRes() },
      reply: async (input: Record<string, unknown>, opts?: { readonly headers?: Record<string, string> }) =>
        overrides?.onPermissionReply
          ? overrides.onPermissionReply(input, opts)
          : { data: true, error: undefined, response: defaultRes() },
    },
    question: {
      list: async (input: Record<string, unknown>, opts?: { readonly headers?: Record<string, string> }) =>
        overrides?.onQuestionList
          ? overrides.onQuestionList(input, opts)
          : { data: [], error: undefined, response: defaultRes() },
      reject: async (input: Record<string, unknown>, opts?: { readonly headers?: Record<string, string> }) =>
        overrides?.onQuestionReject
          ? overrides.onQuestionReject(input, opts)
          : { data: true, error: undefined, response: defaultRes() },
    },
  } as unknown as OpencodeClient
}

async function runWithCapturedOutput(
  fn: () => Promise<void>,
): Promise<{
  readonly exitCode: string | number | null | undefined
  readonly stdout: string
  readonly stderr: string
}> {
  const prevExitCode = process.exitCode
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const origStdoutWrite = process.stdout.write
  const origStderrWrite = process.stderr.write
  process.exitCode = 0
  ;(process.stdout as { write: typeof process.stdout.write }).write = ((chunk: unknown) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"))
    return true
  }) as typeof process.stdout.write
  ;(process.stderr as { write: typeof process.stderr.write }).write = ((chunk: unknown) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"))
    return true
  }) as typeof process.stderr.write
  try {
    await fn()
    const exitCode: string | number | null | undefined = process.exitCode
    return {
      exitCode,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
    }
  } finally {
    ;(process.stdout as { write: typeof process.stdout.write }).write = origStdoutWrite
    ;(process.stderr as { write: typeof process.stderr.write }).write = origStderrWrite
    process.exitCode = prevExitCode
  }
}

describe("PBT-4 & Non-Interactive CLI Contracts", () => {
  test("PBT-4: evaluateRunLoop is total and satisfies quiescence, abort, error, and abandonment laws across all 4 decision branches (seed 128129, 300 runs)", () => {
    // Scenario-weighted generator so steady-state finish_clean, continue, buffering, aborting,
    // httpFailed, and hard-failure branches are all genuinely exercised across 300 runs.
    const steadyCleanOrContinueArb: FastCheck.Arbitrary<RunLoopInput> = FastCheck.record({
      phase: FastCheck.constantFrom("online" as const, "online" as const, "buffering" as const),
      streamClosed: FastCheck.constant(false),
      disposed: FastCheck.constant(false),
      preflightFailed: FastCheck.constant(false),
      bufferOverflow: FastCheck.constant(false),
      admissionTimedOut: FastCheck.constant(false),
      httpSettleTimedOut: FastCheck.constant(false),
      busyIdleMismatchTimedOut: FastCheck.constant(false),
      aborting: FastCheck.constant(false),
      abortReason: FastCheck.constant(undefined),
      abortPostConfirmed: FastCheck.constant(false),
      abortGraceExpired: FastCheck.constant(false),
      httpFailed: FastCheck.boolean(),
      httpSettled: FastCheck.boolean(),
      httpGraceExpired: FastCheck.boolean(),
      requestAdmittedOnStream: FastCheck.boolean(),
      selectedIdle: FastCheck.boolean(),
      selectedBusy: FastCheck.boolean(),
      treeActive: FastCheck.constantFrom(undefined, 0, 0, 1, 2),
      pendingReplies: FastCheck.constantFrom(0, 0, 1),
      hasError: FastCheck.boolean(),
    })

    const abortOrHardFailArb: FastCheck.Arbitrary<RunLoopInput> = FastCheck.record({
      phase: FastCheck.constantFrom("buffering" as const, "online" as const),
      streamClosed: FastCheck.boolean(),
      disposed: FastCheck.boolean(),
      preflightFailed: FastCheck.boolean(),
      bufferOverflow: FastCheck.boolean(),
      admissionTimedOut: FastCheck.boolean(),
      httpSettleTimedOut: FastCheck.boolean(),
      busyIdleMismatchTimedOut: FastCheck.boolean(),
      aborting: FastCheck.boolean(),
      abortReason: FastCheck.constantFrom(undefined, "ceiling" as const, "reply_failed" as const),
      abortPostConfirmed: FastCheck.boolean(),
      abortGraceExpired: FastCheck.boolean(),
      httpFailed: FastCheck.boolean(),
      httpSettled: FastCheck.boolean(),
      httpGraceExpired: FastCheck.boolean(),
      requestAdmittedOnStream: FastCheck.boolean(),
      selectedIdle: FastCheck.boolean(),
      selectedBusy: FastCheck.boolean(),
      treeActive: FastCheck.constantFrom(undefined, 0, 1, 2),
      pendingReplies: FastCheck.integer({ min: 0, max: 2 }),
      hasError: FastCheck.boolean(),
    })

    const arb = FastCheck.oneof(steadyCleanOrContinueArb, abortOrHardFailArb)
    const counts: Record<string, number> = {
      continue: 0,
      finish_clean: 0,
      finish_error: 0,
      finish_abandoned: 0,
    }

    FastCheck.assert(
      FastCheck.property(arb, (input) => {
        const decision = evaluateRunLoop(input)
        expect(["continue", "finish_clean", "finish_error", "finish_abandoned"]).toContain(decision)
        counts[decision] = (counts[decision] ?? 0) + 1

        // Safety: finish_clean is only possible when online, admitted, settled, not busy, treeActive === 0, pendingReplies === 0, no error/abort/httpFailed
        if (decision === "finish_clean") {
          expect(input.phase).toBe("online")
          expect(input.hasError).toBe(false)
          expect(input.aborting).toBe(false)
          expect(input.httpFailed).toBe(false)
          expect(input.httpSettled).toBe(true)
          expect(input.requestAdmittedOnStream).toBe(true)
          expect(input.selectedBusy).toBe(false)
          expect(input.pendingReplies).toBe(0)
          expect(input.treeActive).toBe(0)
        }

        // Buffering without fatal interruption, abort, or HTTP failure must continue
        if (
          input.phase === "buffering" &&
          !input.streamClosed &&
          !input.disposed &&
          !input.preflightFailed &&
          !input.bufferOverflow &&
          !input.admissionTimedOut &&
          !input.httpSettleTimedOut &&
          !input.busyIdleMismatchTimedOut &&
          !input.aborting &&
          !input.httpFailed
        ) {
          expect(decision).toBe("continue")
        }

        // Clean steady-state quiescence finishes cleanly
        if (
          input.phase === "online" &&
          !input.streamClosed &&
          !input.disposed &&
          !input.preflightFailed &&
          !input.bufferOverflow &&
          !input.admissionTimedOut &&
          !input.httpSettleTimedOut &&
          !input.busyIdleMismatchTimedOut &&
          !input.aborting &&
          !input.httpFailed &&
          input.httpSettled &&
          input.requestAdmittedOnStream &&
          !input.selectedBusy &&
          input.treeActive === 0 &&
          input.pendingReplies === 0 &&
          !input.hasError
        ) {
          expect(decision).toBe("finish_clean")
        }
      }),
      { seed: 128129, numRuns: 300 },
    )

    // Verify all 4 decision branches were actually exercised (non-vacuous PBT)
    expect(counts.finish_clean).toBeGreaterThan(0)
    expect(counts.continue).toBeGreaterThan(0)
    expect(counts.finish_error).toBeGreaterThan(0)
    expect(counts.finish_abandoned).toBeGreaterThan(0)

    // Deterministic guard: pendingReplies > 0 MUST block finish_clean even when all other fields are clean
    expect(evaluateRunLoop(makeBaseRunLoopInput({ treeActive: 0, pendingReplies: 0 }))).toBe("finish_clean")
    expect(evaluateRunLoop(makeBaseRunLoopInput({ treeActive: 0, pendingReplies: 1 }))).toBe("continue")
    expect(evaluateRunLoop(makeBaseRunLoopInput({ treeActive: 0, pendingReplies: 2 }))).toBe("continue")
  })

  test("parseCeilingMs, armCeilingTimer, shouldArmCeiling, and shouldArmBusyIdleMismatch enforce timer bounds", () => {
    expect(parseCeilingMs(undefined)).toBe(DEFAULT_CEILING_MS)
    expect(parseCeilingMs("")).toBe(DEFAULT_CEILING_MS)
    expect(parseCeilingMs("0")).toBe(0)
    expect(parseCeilingMs("1500")).toBe(1500)
    expect(parseCeilingMs("-5")).toBe(DEFAULT_CEILING_MS)
    expect(parseCeilingMs("not-a-number")).toBe(DEFAULT_CEILING_MS)

    // armCeilingTimer chunks delays safely and arms a handle that can be cleared before firing
    let fired = 0
    const timerState = {
      ceilingTimer: undefined as ReturnType<typeof setTimeout> | undefined,
      ceilingMs: MAX_TIMER_DELAY_MS + 500,
      terminated: false,
      aborting: false,
    } as unknown as NonInteractiveState
    armCeilingTimer(timerState, () => true, () => {
      fired += 1
    })
    expect(timerState.ceilingTimer).toBeDefined()
    if (timerState.ceilingTimer !== undefined) {
      clearTimeout(timerState.ceilingTimer)
      timerState.ceilingTimer = undefined
    }
    expect(fired).toBe(0)

    // Zero or negative ceilingMs does not arm a timer
    const zeroState = { ...timerState, ceilingMs: 0 } as unknown as NonInteractiveState
    armCeilingTimer(zeroState, () => true, () => {
      fired += 1
    })
    expect(zeroState.ceilingTimer).toBeUndefined()

    const baseState = {
      phase: "online",
      terminated: false,
      aborting: false,
      disposed: false,
      streamClosed: false,
      preflightFailed: false,
      bufferOverflow: false,
      admissionTimedOut: false,
      httpSettleTimedOut: false,
      busyIdleMismatchTimedOut: false,
      httpFailed: false,
      httpSubmitFailed: false,
      httpSettled: true,
      requestAdmittedOnStream: true,
      treeActive: 1,
      selectedIdle: true,
      selectedBusy: false,
      pendingReplyKeys: new Set<string>(),
      activeMoveConfirm: undefined,
      replayingMoveConfirmations: 0,
      ceilingTimer: undefined,
      busyIdleMismatchTimer: undefined,
      ceilingMs: 5_000,
      busyIdleMismatchMs: 5_000,
    } as unknown as NonInteractiveState

    expect(shouldArmCeiling(baseState)).toBe(true)
    expect(shouldArmCeiling({ ...baseState, ceilingMs: 0 })).toBe(false)
    expect(shouldArmBusyIdleMismatch({ ...baseState, selectedBusy: true, selectedIdle: false, treeActive: 0 })).toBe(
      true,
    )
    expect(shouldArmBusyIdleMismatch(baseState)).toBe(false)
    expect(shouldArmBusyIdleMismatch({ ...baseState, selectedBusy: true, treeActive: 1 })).toBe(false)
  })

  test("scope header encoding, parsing, learning, and routing helpers handle ASCII, UTF-8, fixed workspaces, and invalid values", () => {
    const dirHeader = encodeScopeHeader("/tmp/工作区/repo", undefined, false)
    expect(parseScopeHeader(dirHeader)).toEqual({
      kind: "valid",
      scope: JSON.stringify(["dir", "/tmp/工作区/repo"]),
      fixedWorkspace: undefined,
    })

    const wsHeader = encodeScopeHeader("/tmp/repo", "wrk_fixed_1", true)
    expect(parseScopeHeader(wsHeader)).toEqual({
      kind: "valid",
      scope: JSON.stringify(["ws", "wrk_fixed_1"]),
      fixedWorkspace: "wrk_fixed_1",
    })

    expect(parseScopeHeader(undefined)).toEqual({ kind: "absent" })
    expect(parseScopeHeader("not-json")).toEqual({ kind: "malformed" })
    expect(parseScopeHeader(JSON.stringify(["bad", "x"]))).toEqual({ kind: "malformed" })

    const dirScope = JSON.stringify(["dir", "/tmp/a"])
    const wsScope = JSON.stringify(["ws", "wrk_1"])
    expect(concreteRouteFromScope(dirScope)).toEqual({ directory: "/tmp/a" })
    expect(concreteRouteFromScope(wsScope, "/fallback")).toEqual({ directory: "/fallback", workspace: "wrk_1" })
    expect(encodeExpectedScopeHeader(dirScope)).toBe(dirScope)
    expect(encodeExpectedScopeHeader(wsScope)).toBe(wsScope)
    expect(transportRouteForReply({ directory: "/old" }, dirScope)).toEqual({ directory: "/tmp/a" })
    expect(transportRouteForReply({ directory: "/old" }, wsScope)).toEqual({ directory: "/old" })

    const scopeState = {
      sawAnyScopeHeader: false,
      sawNonFixedScopeHeader: false,
      serverFixedWorkspace: undefined,
      resolvedRouteScopes: new Map<string, string>(),
      aliasRouteKeys: new Set<string>(),
      trustedWorkspacesBySession: new Map<string, Set<string>>(),
      observedExecDirsBySession: new Map<string, Set<string>>(),
      unconfirmedHandledPermissions: new Map(),
      unconfirmedNotFoundPermissions: new Map(),
      unconfirmedHandledQuestions: new Map(),
      unconfirmedNotFoundQuestions: new Map(),
      inFlightPermissions: new Set(),
      inFlightQuestions: new Set(),
      watchedSessions: new Set(["ses_1"]),
      authorizedSessions: new Set(["ses_1"]),
      sessionRoutes: new Map(),
      preflightRoutes: new Map(),
      preflightRouteVersion: 0,
    } as unknown as NonInteractiveState

    const hdrs = new Headers({ [SCOPE_HEADER]: encodeScopeHeader("/tmp/learned", undefined, false) })
    learnServerScope(scopeState, { directory: "/tmp/learned" }, hdrs)
    expect(scopeState.sawAnyScopeHeader).toBe(true)
    expect(resolveEffectiveScope(scopeState, { directory: "/tmp/learned" })).toBe(
      JSON.stringify(["dir", "/tmp/learned"]),
    )

    recordObservedExecDir(scopeState, "ses_1", {
      directory: "/tmp/exec-1",
      payload: { type: "session.status", properties: { sessionID: "ses_1", status: { type: "busy" } } },
    } as GlobalEvent)
    expect(scopeState.observedExecDirsBySession.get("ses_1")?.size).toBe(1)
  })

  test("replyHandledKey and replyNotFoundKey are injective across delimiter-containing IDs and scopes", () => {
    FastCheck.assert(
      FastCheck.property(
        FastCheck.string(),
        FastCheck.string(),
        FastCheck.string(),
        FastCheck.string(),
        (a1, b1, a2, b2) => {
          const samePair = a1 === a2 && b1 === b2
          expect(replyHandledKey(a1, b1) === replyHandledKey(a2, b2)).toBe(samePair)
        },
      ),
      { seed: 128129, numRuns: 200 },
    )

    expect(replyNotFoundKey("a:b", "c", "d")).not.toBe(replyNotFoundKey("a", "b:c", "d"))
    expect(replyScopeKey({ directory: "/a" })).toBe(JSON.stringify(["dir", "/a"]))
    expect(replyScopeKey({ workspace: "wrk_1" })).toBe(JSON.stringify(["ws", "wrk_1"]))
  })

  test("safeFormatRunError, serializeRunError, extractSdkError, and readBoundedErrorBody are total and bounded", async () => {
    const throwingObj = Object.create(null)
    Object.defineProperty(throwingObj, "message", {
      get() {
        throw new Error("getter-boom")
      },
    })
    const formatted = safeFormatRunError(throwingObj)
    expect(typeof formatted).toBe("string")
    expect(formatted.length).toBeGreaterThan(0)

    const serialized = serializeRunError(new Error("disk full"), "disk full")
    expect(serialized).toBeDefined()

    const extracted = extractSdkError({ name: "APIError", data: { message: "bad request" } })
    expect(extracted).toBeDefined()

    const bigBody = "x".repeat(200_000)
    const bounded = await readBoundedErrorBody(
      new Response(bigBody, { status: 500 }).body,
      new AbortController().signal,
      2_000,
      1_024,
    )
    expect(bounded.length).toBeLessThanOrEqual(1_024)
  })

  test("executeNonInteractive completes cleanly after parent and child tree activity drains to zero", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dir = "/tmp/ni-clean"
    const scopeHdr = encodeScopeHeader(dir, undefined, false)
    const client = makeMockClient(sse, scopeHdr, {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dir },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_1"
        queueMicrotask(() => {
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_root", sessionID: "ses_root", active: 1, messageID },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_root", sessionID: "ses_child", active: 2 },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "message.part.updated",
              properties: {
                part: {
                  id: "prt_1",
                  sessionID: "ses_root",
                  messageID: "msg_a1",
                  type: "text",
                  text: "hello from tree",
                  time: { start: 1, end: 2 },
                },
              },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "session.status",
              properties: { sessionID: "ses_root", status: { type: "idle" } },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_root", sessionID: "ses_root", active: 1 },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_root", sessionID: "ses_child", active: 0 },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_root",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "hi" }],
        initialRoute: { directory: dir },
        initialSawScopeHeader: true,
        initialScopeHeader: scopeHdr,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      } satisfies NonInteractiveInput),
    )

    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain("hello from tree")
  })

  test("executeNonInteractive conservatively confirms queued workspace moves and preserves intermediate A -> B -> C output in FIFO order", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dirA = "/tmp/move-a"
    const dirB = "/tmp/move-b"
    const dirC = "/tmp/move-c"
    const wsB = "wrk_move_b"
    const wsC = "wrk_move_c"
    const hdrA = encodeScopeHeader(dirA, undefined, false)
    const hdrB = encodeScopeHeader(dirB, wsB, false)
    const hdrC = encodeScopeHeader(dirC, wsC, false)
    let sessionGetCount = 0

    const client = makeMockClient(sse, hdrA, {
      onSessionGet: async ({ sessionID }) => {
        sessionGetCount += 1
        if (sessionGetCount === 1) {
          return {
            data: { id: sessionID, directory: dirA },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } }),
          }
        }
        if (sessionGetCount === 2) {
          return {
            data: { id: sessionID, directory: dirB, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrB } }),
          }
        }
        return {
          data: { id: sessionID, directory: dirC, workspaceID: wsC },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_m1"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_move", sessionID: "ses_move", active: 1, messageID },
            },
          })
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_move", location: { directory: dirB, workspaceID: wsB } },
            },
          })
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "message.part.updated",
              properties: {
                part: {
                  id: "prt_b",
                  sessionID: "ses_move",
                  messageID: "msg_b",
                  type: "text",
                  text: "intermediate-ws-B-output",
                  time: { start: 1, end: 2 },
                },
              },
            },
          })
          sse.push({
            directory: dirC,
            workspace: wsC,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_move", location: { directory: dirC, workspaceID: wsC } },
            },
          })
          sse.push({
            directory: dirC,
            workspace: wsC,
            payload: {
              type: "message.part.updated",
              properties: {
                part: {
                  id: "prt_c",
                  sessionID: "ses_move",
                  messageID: "msg_c",
                  type: "text",
                  text: "final-ws-C-output",
                  time: { start: 3, end: 4 },
                },
              },
            },
          })
          sse.push({
            directory: dirC,
            workspace: wsC,
            payload: {
              type: "session.status",
              properties: { sessionID: "ses_move", status: { type: "idle" } },
            },
          })
          sse.push({
            directory: dirC,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_move", sessionID: "ses_move", active: 0 },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrA } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_move",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "move me" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: true,
        initialScopeHeader: hdrA,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(0)
    const idxB = out.stdout.indexOf("intermediate-ws-B-output")
    const idxC = out.stdout.indexOf("final-ws-C-output")
    expect(idxB).toBeGreaterThan(-1)
    expect(idxC).toBeGreaterThan(idxB)
    expect(sessionGetCount).toBeGreaterThanOrEqual(3)
  })

  test("executeNonInteractive fails closed instead of silently discarding intermediate B output when delayed GET already returns C", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dirA = "/tmp/skip-a"
    const dirB = "/tmp/skip-b"
    const dirC = "/tmp/skip-c"
    const wsB = "wrk_skip_b"
    const wsC = "wrk_skip_c"
    const hdrA = encodeScopeHeader(dirA, undefined, false)
    const hdrC = encodeScopeHeader(dirC, wsC, false)
    let getCalls = 0

    const client = makeMockClient(sse, hdrA, {
      onSessionGet: async ({ sessionID }) => {
        getCalls += 1
        if (getCalls === 1) {
          return {
            data: { id: sessionID, directory: dirA },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } }),
          }
        }
        // Delayed GET observes server already at C, skipping intermediate workspace B
        await new Promise((r) => setTimeout(r, 15))
        return {
          data: { id: sessionID, directory: dirC, workspaceID: wsC },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_skip"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_skip", sessionID: "ses_skip", active: 1, messageID },
            },
          })
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_skip", location: { directory: dirB, workspaceID: wsB } },
            },
          })
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "message.part.updated",
              properties: {
                part: {
                  id: "prt_b_skip",
                  sessionID: "ses_skip",
                  messageID: "msg_b_skip",
                  type: "text",
                  text: "unverifiable-ws-B-output",
                  time: { start: 1, end: 2 },
                },
              },
            },
          })
          sse.push({
            directory: dirC,
            workspace: wsC,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_skip", location: { directory: dirC, workspaceID: wsC } },
            },
          })
          sse.push({
            directory: dirC,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_skip", sessionID: "ses_skip", active: 0 },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrA } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_skip",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "skip check" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: true,
        initialScopeHeader: hdrA,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive preflight reply failure in attach mode fails locally without aborting pre-existing session work", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dir = "/tmp/ni-attach-pf"
    const scopeHdr = encodeScopeHeader(dir, undefined, false)
    let abortCalls = 0
    let promptCalls = 0

    const client = makeMockClient(sse, scopeHdr, {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dir },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onQuestionList: async () => ({
        data: [{ id: "que_pf_fail", sessionID: "ses_attach", questions: [] }],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onQuestionReject: async () => ({
        data: undefined,
        error: { name: "ConflictError", data: { message: "scope mismatch" } },
        response: new Response("conflict", { status: 409, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onAbort: async () => {
        abortCalls += 1
        return { data: true, error: undefined }
      },
      onPromptAsync: async () => {
        promptCalls += 1
        return { data: undefined, error: undefined }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_attach",
        format: "json",
        attach: true,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "attach preflight fail" }],
        initialRoute: { directory: dir },
        initialSawScopeHeader: true,
        initialScopeHeader: scopeHdr,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
    expect(promptCalls).toBe(0)
    expect(abortCalls).toBe(0)
  })

  test("executeNonInteractive retries incomplete preflight permission/question scope evidence cleanly and auto-rejects pending prompts", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dir = "/tmp/ni-preflight"
    const scopeHdr = encodeScopeHeader(dir, undefined, false)
    let permListCalls = 0
    const permReplies: Array<{ readonly input: Record<string, unknown>; readonly expectedScope?: string }> = []
    const questionRejects: Array<{ readonly input: Record<string, unknown>; readonly expectedScope?: string }> = []

    const client = makeMockClient(sse, scopeHdr, {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dir },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onPermissionList: async () => {
        permListCalls += 1
        const headers = permListCalls === 1 ? undefined : { [SCOPE_HEADER]: scopeHdr }
        return {
          data: [{ id: "per_1", sessionID: "ses_pf", permission: "bash", patterns: ["ls"], metadata: {}, always: [] }],
          error: undefined,
          response: new Response("[]", { status: 200, headers }),
        }
      },
      onQuestionList: async () => ({
        data: [{ id: "que_1", sessionID: "ses_pf", questions: [] }],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onPermissionReply: async (input, opts) => {
        permReplies.push({ input, expectedScope: opts?.headers?.[EXPECTED_SCOPE_HEADER] })
        return {
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }
      },
      onQuestionReject: async (input, opts) => {
        questionRejects.push({ input, expectedScope: opts?.headers?.[EXPECTED_SCOPE_HEADER] })
        return {
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_pf"
        queueMicrotask(() => {
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_pf", sessionID: "ses_pf", active: 1, messageID },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "session.status",
              properties: { sessionID: "ses_pf", status: { type: "idle" } },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_pf", sessionID: "ses_pf", active: 0 },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_pf",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "preflight" }],
        initialRoute: { directory: dir },
        initialSawScopeHeader: true,
        initialScopeHeader: scopeHdr,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(0)
    expect(permListCalls).toBeGreaterThanOrEqual(2)
    expect(permReplies).toHaveLength(1)
    expect(permReplies[0]!.input).toMatchObject({ requestID: "per_1", reply: "reject" })
    expect(permReplies[0]!.expectedScope).toBe(JSON.stringify(["dir", dir]))
    expect(questionRejects).toHaveLength(1)
    expect(questionRejects[0]!.input).toMatchObject({ requestID: "que_1" })
    expect(questionRejects[0]!.expectedScope).toBe(JSON.stringify(["dir", dir]))
  })

  test("executeNonInteractive fails closed when B output arrives over SSE AFTER confirmation GET already returns C", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dirA = "/tmp/late-b-a"
    const dirB = "/tmp/late-b-b"
    const dirC = "/tmp/late-b-c"
    const wsB = "wrk_late_b"
    const wsC = "wrk_late_c"
    const hdrA = encodeScopeHeader(dirA, undefined, false)
    const hdrC = encodeScopeHeader(dirC, wsC, false)
    let getCalls = 0

    const client = makeMockClient(sse, hdrA, {
      onSessionGet: async ({ sessionID }) => {
        getCalls += 1
        if (getCalls === 1) {
          return {
            data: { id: sessionID, directory: dirA },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } }),
          }
        }
        // GET returns C while B's output has NOT arrived yet; push B's output AFTER GET returns
        setTimeout(() => {
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "message.part.updated",
              properties: {
                part: {
                  id: "prt_late_b",
                  sessionID: "ses_late_b",
                  messageID: "msg_late_b",
                  type: "text",
                  text: "late-B-after-GET-C",
                  time: { start: 1, end: 2 },
                },
              },
            },
          })
          sse.push({
            directory: dirC,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_late_b", sessionID: "ses_late_b", active: 0 },
            },
          })
        }, 15)
        return {
          data: { id: sessionID, directory: dirC, workspaceID: wsC },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_late_b_req"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_late_b", sessionID: "ses_late_b", active: 1, messageID },
            },
          })
          // Only move(B) is queued when GET runs; no B output is queued yet
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_late_b", location: { directory: dirB, workspaceID: wsB } },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrA } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_late_b",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "late B output check" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: true,
        initialScopeHeader: hdrA,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive ignores workspace-tagged foreign session.tree.activity frames", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dir = "/tmp/ni-foreign-act"
    const scopeHdr = encodeScopeHeader(dir, undefined, false)

    const client = makeMockClient(sse, scopeHdr, {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dir },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_for_act"
        queueMicrotask(() => {
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_for_act", sessionID: "ses_for_act", active: 1, messageID },
            },
          })
          // Forged/remote workspace-tagged active: 0 MUST be ignored
          sse.push({
            directory: dir,
            workspace: "wrk_foreign_ignored",
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_for_act", sessionID: "ses_for_act", active: 0 },
            },
          })
          setTimeout(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "message.part.updated",
                properties: {
                  part: {
                    id: "prt_after_foreign",
                    sessionID: "ses_for_act",
                    messageID: "msg_after_foreign",
                    type: "text",
                    text: "survived-foreign-activity-zero",
                    time: { start: 1, end: 2 },
                  },
                },
              },
            })
            sse.push({
              directory: dir,
              payload: {
                type: "session.status",
                properties: { sessionID: "ses_for_act", status: { type: "idle" } },
              },
            })
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_for_act", sessionID: "ses_for_act", active: 0 },
              },
            })
          }, 15)
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_for_act",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "foreign act" }],
        initialRoute: { directory: dir },
        initialSawScopeHeader: true,
        initialScopeHeader: scopeHdr,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain("survived-foreign-activity-zero")
  })

  test("executeNonInteractive ceiling timeout aborts active session tree and exits non-zero", async () => {
    const prevCeiling = process.env.OPENCODE_RUN_AGENT_WAIT_MS
    process.env.OPENCODE_RUN_AGENT_WAIT_MS = "80"
    try {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      const dir = "/tmp/ni-ceiling"
      const scopeHdr = encodeScopeHeader(dir, undefined, false)
      let abortCalls = 0

      const client = makeMockClient(sse, scopeHdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dir },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }),
        onAbort: async () => {
          abortCalls += 1
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "session.status",
                properties: { sessionID: "ses_ceil", status: { type: "idle" } },
              },
            })
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_ceil", sessionID: "ses_ceil", active: 0 },
              },
            })
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_ceil"
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_ceil", sessionID: "ses_ceil", active: 1, messageID },
              },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
          }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_ceil",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "wait ceiling" }],
          initialRoute: { directory: dir },
          initialSawScopeHeader: true,
          initialScopeHeader: scopeHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(abortCalls).toBeGreaterThanOrEqual(1)
      expect(out.exitCode).toBe(1)
    } finally {
      if (prevCeiling === undefined) delete process.env.OPENCODE_RUN_AGENT_WAIT_MS
      if (prevCeiling !== undefined) process.env.OPENCODE_RUN_AGENT_WAIT_MS = prevCeiling
    }
  })

  test("executeNonInteractive does not exit on active: 0 while an in-flight permission reply is still pending", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dir = "/tmp/ni-hold-reply"
    const scopeHdr = encodeScopeHeader(dir, undefined, false)
    let releaseReply!: () => void
    const replyGate = new Promise<void>((resolve) => {
      releaseReply = resolve
    })
    let replyEntered!: () => void
    const replyStarted = new Promise<void>((resolve) => {
      replyEntered = resolve
    })
    let replyResolved = false

    const client = makeMockClient(sse, scopeHdr, {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dir },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onPermissionReply: async () => {
        replyEntered()
        await replyGate
        replyResolved = true
        return {
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_hold_reply"
        queueMicrotask(() => {
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_hold_reply", sessionID: "ses_hold_reply", active: 1, messageID },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "permission.asked",
              properties: {
                id: "per_hold",
                sessionID: "ses_hold_reply",
                permission: "bash",
                patterns: ["echo hold"],
                metadata: {},
                always: [],
              },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }
      },
    })

    let finished = false
    const runPromise = runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_hold_reply",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "hold reply" }],
        initialRoute: { directory: dir },
        initialSawScopeHeader: true,
        initialScopeHeader: scopeHdr,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    ).then((res) => {
      finished = true
      return res
    })

    // Wait until permission reply is in flight, then emit idle + active: 0
    await replyStarted
    sse.push({
      directory: dir,
      payload: {
        type: "session.status",
        properties: { sessionID: "ses_hold_reply", status: { type: "idle" } },
      },
    })
    sse.push({
      directory: dir,
      payload: {
        type: "session.tree.activity",
        properties: { rootID: "ses_hold_reply", sessionID: "ses_hold_reply", active: 0 },
      },
    })
    await new Promise((r) => setTimeout(r, 25))
    expect(finished).toBe(false)
    expect(replyResolved).toBe(false)

    // Releasing the pending reply allows clean exit 0
    releaseReply()
    const out = await runPromise
    expect(replyResolved).toBe(true)
    expect(out.exitCode).toBe(0)
  })

  test("executeNonInteractive rejects HTTP 200 permission reply carrying a conflicting scope header", async () => {
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const dirA = "/tmp/ni-scope-conflict-a"
    const dirB = "/tmp/ni-scope-conflict-b"
    const hdrA = encodeScopeHeader(dirA, undefined, false)
    const hdrB = encodeScopeHeader(dirB, undefined, false)
    let abortCalls = 0

    const client = makeMockClient(sse, hdrA, {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dirA },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } }),
      }),
      onAbort: async () => {
        abortCalls += 1
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: { type: "session.tree.activity", properties: { rootID: "ses_conf", sessionID: "ses_conf", active: 0 } },
          })
        })
        return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
      },
      onPermissionReply: async () => ({
        data: true,
        error: undefined,
        // Conflicting scope header on HTTP 200 MUST be rejected rather than accepted
        response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrB } }),
      }),
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_conf"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_conf", sessionID: "ses_conf", active: 1, messageID },
            },
          })
          sse.push({
            directory: dirA,
            payload: {
              type: "permission.asked",
              properties: {
                id: "per_conf",
                sessionID: "ses_conf",
                permission: "bash",
                patterns: ["echo hi"],
                metadata: {},
                always: [],
              },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrA } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_conf",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "scope conflict" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: true,
        initialScopeHeader: hdrA,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
    expect(abortCalls).toBeGreaterThanOrEqual(1)
  })

  test("executeNonInteractive watchdogs terminate cleanly on admission, move-confirm, http-settle, busy-idle mismatch, and reply timeouts", async () => {
    const dir = "/tmp/ni-watchdogs"
    const scopeHdr = encodeScopeHeader(dir, undefined, false)

    // 1. Stalled admission timeout (HTTP 204 returns, but stream never emits messageID admission)
    {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      const client = makeMockClient(sse, scopeHdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dir },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }),
        onPromptAsync: async () => ({
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }),
      })
      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_wd_adm",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "adm timeout" }],
          initialRoute: { directory: dir },
          initialSawScopeHeader: true,
          initialScopeHeader: scopeHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
          admissionTimeoutMs: 40,
        }),
      )
      expect(out.exitCode).toBe(1)
    }

    // 2. Move confirmation GET timeout
    {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let gets = 0
      const client = makeMockClient(sse, scopeHdr, {
        onSessionGet: async ({ sessionID }) => {
          gets += 1
          if (gets === 1) {
            return {
              data: { id: sessionID, directory: dir },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
            }
          }
          // Stall move confirmation GET beyond moveConfirmTimeoutMs
          await new Promise((r) => setTimeout(r, 400))
          return {
            data: { id: sessionID, directory: dir, workspaceID: "wrk_hang" },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
          }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_wd_move"
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_wd_move", sessionID: "ses_wd_move", active: 1, messageID },
              },
            })
            sse.push({
              directory: "/tmp/hang-ws",
              workspace: "wrk_hang",
              payload: {
                type: "session.next.moved",
                properties: { sessionID: "ses_wd_move", location: { directory: "/tmp/hang-ws", workspaceID: "wrk_hang" } },
              },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
          }
        },
      })
      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_wd_move",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "move timeout" }],
          initialRoute: { directory: dir },
          initialSawScopeHeader: true,
          initialScopeHeader: scopeHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
          moveConfirmTimeoutMs: 40,
        }),
      )
      expect(out.exitCode).toBe(1)
    }

    // 3. HTTP settle wait timeout (stream reaches active: 0, but POST promptAsync never resolves)
    {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      const client = makeMockClient(sse, scopeHdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dir },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }),
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_wd_http"
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_wd_http", sessionID: "ses_wd_http", active: 1, messageID },
              },
            })
            sse.push({
              directory: dir,
              payload: {
                type: "session.status",
                properties: { sessionID: "ses_wd_http", status: { type: "idle" } },
              },
            })
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_wd_http", sessionID: "ses_wd_http", active: 0 },
              },
            })
          })
          return await new Promise(() => {})
        },
      })
      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_wd_http",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "http settle timeout" }],
          initialRoute: { directory: dir },
          initialSawScopeHeader: true,
          initialScopeHeader: scopeHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
          httpSettleWaitMs: 40,
        }),
      )
      expect(out.exitCode).toBe(1)
    }

    // 4. Busy/idle mismatch timeout (active: 0 arrived while selectedBusy remained true)
    {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      const client = makeMockClient(sse, scopeHdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dir },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }),
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_wd_bi"
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_wd_bi", sessionID: "ses_wd_bi", active: 1, messageID },
              },
            })
            sse.push({
              directory: dir,
              payload: {
                type: "session.status",
                properties: { sessionID: "ses_wd_bi", status: { type: "busy" } },
              },
            })
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_wd_bi", sessionID: "ses_wd_bi", active: 0 },
              },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
          }
        },
      })
      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_wd_bi",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "busy idle mismatch" }],
          initialRoute: { directory: dir },
          initialSawScopeHeader: true,
          initialScopeHeader: scopeHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
          busyIdleMismatchMs: 40,
        }),
      )
      expect(out.exitCode).toBe(1)
    }

    // 5. Permission reply timeout triggers abort and exits non-zero
    {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let abortCalls = 0
      const client = makeMockClient(sse, scopeHdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dir },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }),
        onAbort: async () => {
          abortCalls += 1
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_wd_rep", sessionID: "ses_wd_rep", active: 0 },
              },
            })
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPermissionReply: async () => await new Promise(() => {}),
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_wd_rep"
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_wd_rep", sessionID: "ses_wd_rep", active: 1, messageID },
              },
            })
            sse.push({
              directory: dir,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_wd_rep",
                  sessionID: "ses_wd_rep",
                  permission: "bash",
                  patterns: ["echo hang"],
                  metadata: {},
                  always: [],
                },
              },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
          }
        },
      })
      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_wd_rep",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "reply timeout" }],
          initialRoute: { directory: dir },
          initialSawScopeHeader: true,
          initialScopeHeader: scopeHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
          replyTimeoutMs: 40,
        }),
      )
      expect(out.exitCode).toBe(1)
      expect(abortCalls).toBeGreaterThanOrEqual(1)
    }
  })

  test("executeNonInteractive accepts unconfirmed HTTP 200 scope learning and rejects confirmed missing or malformed scope headers", async () => {
    const dirInit = "/tmp/ni-unconf-init"
    const wsFixed = "wrk_fixed_learned"
    const hdrFixed = encodeScopeHeader("/tmp/ni-fixed-dir", wsFixed, true)

    // 1. Unconfirmed initial run learns serverFixedWorkspace on HTTP 200 permission reply without false rejection
    {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let abortCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirInit },
          error: undefined,
          // Headerless GET so inFlightEntry starts unconfirmed
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({ data: [], error: undefined, response: new Response("[]", { status: 200 }) }),
        onQuestionList: async () => ({ data: [], error: undefined, response: new Response("[]", { status: 200 }) }),
        onAbort: async () => {
          abortCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPermissionReply: async () => {
          queueMicrotask(() => {
            sse.push({
              directory: dirInit,
              payload: { type: "session.status", properties: { sessionID: "ses_unconf", status: { type: "idle" } } },
            })
            sse.push({
              directory: dirInit,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_unconf", sessionID: "ses_unconf", active: 0 },
              },
            })
          })
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixed } }),
          }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_unconf"
          queueMicrotask(() => {
            sse.push({
              directory: dirInit,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_unconf", sessionID: "ses_unconf", active: 1, messageID },
              },
            })
            sse.push({
              directory: dirInit,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_unconf",
                  sessionID: "ses_unconf",
                  permission: "bash",
                  patterns: ["ls"],
                  metadata: {},
                  always: [],
                },
              },
            })
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_unconf",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "learn scope" }],
          initialRoute: { directory: dirInit },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      expect(out.exitCode).toBe(0)
      expect(abortCalls).toBe(0)
    }

    // 2. Confirmed permission reply with missing scope header and confirmed question reply with malformed scope header both reject
    for (const mode of ["perm-missing", "question-malformed"] as const) {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      const dir = `/tmp/ni-${mode}`
      const hdr = encodeScopeHeader(dir, undefined, false)
      const sid = mode === "perm-missing" ? "ses_pm" : "ses_qm"
      let abortCalls = 0
      const client = makeMockClient(sse, hdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dir },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdr } }),
        }),
        onAbort: async () => {
          abortCalls += 1
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPermissionReply: async () => ({
          data: true,
          error: undefined,
          response: new Response("true", { status: 200 }),
        }),
        onQuestionReject: async () => ({
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: "not-valid-json" } }),
        }),
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : `msg_${mode}`
          queueMicrotask(() => {
            sse.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 1, messageID },
              },
            })
            if (mode === "perm-missing") {
              sse.push({
                directory: dir,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_miss",
                    sessionID: sid,
                    permission: "bash",
                    patterns: ["ls"],
                    metadata: {},
                    always: [],
                  },
                },
              })
              return
            }
            sse.push({
              directory: dir,
              payload: {
                type: "question.asked",
                properties: { id: "que_mal", sessionID: sid, questions: [] },
              },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdr } }),
          }
        },
      })
      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: mode }],
          initialRoute: { directory: dir },
          initialSawScopeHeader: true,
          initialScopeHeader: hdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      expect(out.exitCode).toBe(1)
      expect(abortCalls).toBeGreaterThanOrEqual(1)
    }
  })

  test("executeNonInteractive fails closed when fixed workspace C is discovered mid-flight during move-to-B confirmation (real SDK fetch)", async () => {
    const dirA = "/tmp/ni-sdk-fixed-a"
    const dirB = "/tmp/ni-sdk-fixed-b"
    const dirC = "/tmp/ni-sdk-fixed-c"
    const wsB = "wrk_sdk_b"
    const wsC = "wrk_sdk_c"
    const hdrFixedC = encodeScopeHeader(dirC, wsC, true)

    let releasePrompt!: () => void
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let releaseMoveGet!: () => void
    const moveGetGate = new Promise<void>((resolve) => {
      releaseMoveGet = resolve
    })
    let moveGetEntered!: () => void
    const moveGetStarted = new Promise<void>((resolve) => {
      moveGetEntered = resolve
    })

    const encoder = new TextEncoder()
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>
    const pushSse = (frame: Record<string, unknown>) => {
      sseCtrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
    }

    let getCount = 0
    const mockFetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input, init)
      const url = new URL(req.url)
      if (url.pathname === "/global/event") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseCtrl = controller
            pushSse({ directory: "global", payload: { type: "server.connected", properties: {} } })
          },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/session/ses_sdk_fix") {
        getCount += 1
        if (getCount === 1) {
          // Headerless preflight GET
          return new Response(JSON.stringify({ id: "ses_sdk_fix", directory: dirA }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        // Second GET is the move-to-B confirmation; wait until promptAsync sets serverFixedWorkspace=C, then return C
        moveGetEntered()
        await moveGetGate
        return new Response(JSON.stringify({ id: "ses_sdk_fix", directory: dirC, workspaceID: wsC }), {
          status: 200,
          headers: { "content-type": "application/json", [SCOPE_HEADER]: hdrFixedC },
        })
      }
      if (url.pathname === "/session/ses_sdk_fix/children" || url.pathname === "/permission" || url.pathname === "/question") {
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (url.pathname === "/config") {
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (url.pathname === "/session/ses_sdk_fix/message" || url.pathname === "/session/ses_sdk_fix/prompt_async") {
        const body = (await req.json()) as { readonly messageID?: string }
        const messageID = body.messageID ?? "msg_sdk_fix"
        queueMicrotask(() => {
          pushSse({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_sdk_fix", sessionID: "ses_sdk_fix", active: 1, messageID },
            },
          })
          // Foreign move to B arrives and starts move confirmation while prompt request is still in flight
          pushSse({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_sdk_fix", location: { directory: dirB, workspaceID: wsB } },
            },
          })
        })
        await moveGetStarted
        // Now return HTTP 200 carrying fixed workspace C BEFORE the move GET resolves
        await promptGate
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json", [SCOPE_HEADER]: hdrFixedC },
        })
      }
      if (url.pathname === "/session/ses_sdk_fix/abort") {
        return new Response("true", { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
    }
    const sdkFetch: typeof globalThis.fetch = Object.assign(mockFetchImpl, { preconnect: () => {} })
    const sdk = createOpencodeClient({ baseUrl: "http://opencode.internal", fetch: sdkFetch, directory: dirA })

    const runPromise = runWithCapturedOutput(() =>
      executeNonInteractive({
        client: sdk,
        sessionID: "ses_sdk_fix",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "fixed-ws mid-move" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: false,
        httpFetch: sdkFetch,
        sseFetch: sdkFetch,
      }),
    )

    await moveGetStarted
    releasePrompt()
    await new Promise((r) => setTimeout(r, 15))
    releaseMoveGet()
    await new Promise((r) => setTimeout(r, 15))
    try {
      pushSse({
        directory: dirB,
        workspace: wsB,
        payload: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "prt_sdk_b",
              sessionID: "ses_sdk_fix",
              messageID: "msg_sdk_b",
              type: "text",
              text: "late-B-output",
              time: { start: 1, end: 2 },
            },
          },
        },
      })
      pushSse({
        directory: dirC,
        payload: {
          type: "session.tree.activity",
          properties: { rootID: "ses_sdk_fix", sessionID: "ses_sdk_fix", active: 0 },
        },
      })
    } catch {}

    const out = await runPromise
    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive fails closed on second queued move C when first move confirmation discovers fixed workspace B (real SDK fetch)", async () => {
    const dirA = "/tmp/ni-sdk-q2-a"
    const dirB = "/tmp/ni-sdk-q2-b"
    const dirC = "/tmp/ni-sdk-q2-c"
    const hdrFixedB = encodeScopeHeader(dirB, "ws_q2_B", true)
    const encoder = new TextEncoder()
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>
    const pushSse = (frame: Record<string, unknown>) => {
      sseCtrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
    }
    let getCalls = 0
    let resolveMoveGet!: () => void
    const moveGetGate = new Promise<void>((r) => {
      resolveMoveGet = r
    })

    const mockFetchImpl = async (inputUrl: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = inputUrl instanceof Request ? inputUrl : new Request(inputUrl, init)
      const parsed = new URL(req.url)
      if (parsed.pathname === "/global/event") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseCtrl = controller
            pushSse({ directory: "global", payload: { type: "server.connected", properties: {} } })
          },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      if (parsed.pathname === "/session/ses_sdk_q2") {
        getCalls += 1
        if (getCalls === 1) {
          return new Response(JSON.stringify({ id: "ses_sdk_q2", directory: dirA }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        await moveGetGate
        // First move confirmation returns workspace B AND reveals fixed workspace B
        return new Response(JSON.stringify({ id: "ses_sdk_q2", directory: dirB, workspaceID: "ws_q2_B" }), {
          status: 200,
          headers: { "content-type": "application/json", [SCOPE_HEADER]: hdrFixedB },
        })
      }
      if (
        parsed.pathname === "/session/ses_sdk_q2/children" ||
        parsed.pathname === "/permission" ||
        parsed.pathname === "/question"
      ) {
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (parsed.pathname === "/config") {
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (parsed.pathname === "/session/ses_sdk_q2/prompt_async" || parsed.pathname === "/session/ses_sdk_q2/message") {
        const body = (await req.json()) as { readonly messageID?: string }
        const messageID = body.messageID ?? "msg_q2"
        queueMicrotask(() => {
          pushSse({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_sdk_q2", sessionID: "ses_sdk_q2", active: 1, messageID },
            },
          })
          // Queue Move 1 (A -> B) and Move 2 (B -> C) while serverFixedWorkspace is still unknown
          pushSse({
            directory: dirB,
            workspace: "ws_q2_B",
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_sdk_q2", location: { directory: dirB, workspaceID: "ws_q2_B" } },
            },
          })
          pushSse({
            directory: dirC,
            workspace: "ws_q2_C",
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_sdk_q2", location: { directory: dirC, workspaceID: "ws_q2_C" } },
            },
          })
          pushSse({
            directory: dirC,
            workspace: "ws_q2_C",
            payload: {
              type: "message.part.updated",
              properties: {
                part: {
                  id: "prt_q2_c",
                  sessionID: "ses_sdk_q2",
                  messageID: "msg_q2_out",
                  type: "text",
                  text: "output-from-C",
                  time: { start: 1, end: 2 },
                },
              },
            },
          })
          pushSse({
            directory: dirC,
            payload: { type: "session.status", properties: { sessionID: "ses_sdk_q2", status: { type: "idle" } } },
          })
          pushSse({
            directory: dirC,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_sdk_q2", sessionID: "ses_sdk_q2", active: 0 },
            },
          })
          setTimeout(() => resolveMoveGet(), 10)
        })
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (parsed.pathname === "/session/ses_sdk_q2/abort") {
        return new Response("true", { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    const mockFetch: typeof globalThis.fetch = Object.assign(mockFetchImpl, { preconnect: () => {} })

    const sdkClient = createOpencodeClient({
      baseUrl: "http://opencode.internal",
      directory: dirA,
      fetch: mockFetch,
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client: sdkClient,
        sessionID: "ses_sdk_q2",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "two queued moves" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: false,
        httpFetch: mockFetch,
        sseFetch: mockFetch,
      }),
    )

    expect(getCalls).toBe(2)
    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive fails closed when prompt discovers fixed workspace B while in-flight move-to-B confirmation GET returns C (real SDK fetch)", async () => {
    const dirA = "/tmp/ni-sdk-fixb-a"
    const dirB = "/tmp/ni-sdk-fixb-b"
    const dirC = "/tmp/ni-sdk-fixb-c"
    const wsB = "ws_fixb_B"
    const wsC = "ws_fixb_C"
    const hdrFixedB = encodeScopeHeader(dirB, wsB, true)

    let releasePrompt!: () => void
    const promptGate = new Promise<void>((r) => {
      releasePrompt = r
    })
    let releaseMoveGet!: () => void
    const moveGetGate = new Promise<void>((r) => {
      releaseMoveGet = r
    })
    let moveGetEntered!: () => void
    const moveGetStarted = new Promise<void>((r) => {
      moveGetEntered = r
    })

    const encoder = new TextEncoder()
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>
    const pushSse = (frame: Record<string, unknown>) => {
      sseCtrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
    }

    let getCount = 0
    const mockFetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input, init)
      const url = new URL(req.url)
      if (url.pathname === "/global/event") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseCtrl = controller
            pushSse({ directory: "global", payload: { type: "server.connected", properties: {} } })
          },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/session/ses_sdk_fixb") {
        getCount += 1
        if (getCount === 1) {
          return new Response(JSON.stringify({ id: "ses_sdk_fixb", directory: dirA }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        moveGetEntered()
        await moveGetGate
        // Confirmation GET for move-to-B returns mismatched workspace C!
        return new Response(JSON.stringify({ id: "ses_sdk_fixb", directory: dirC, workspaceID: wsC }), {
          status: 200,
          headers: { "content-type": "application/json", [SCOPE_HEADER]: hdrFixedB },
        })
      }
      if (
        url.pathname === "/session/ses_sdk_fixb/children" ||
        url.pathname === "/permission" ||
        url.pathname === "/question"
      ) {
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (url.pathname === "/config") {
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (url.pathname === "/session/ses_sdk_fixb/message" || url.pathname === "/session/ses_sdk_fixb/prompt_async") {
        const body = (await req.json()) as { readonly messageID?: string }
        const messageID = body.messageID ?? "msg_sdk_fixb"
        queueMicrotask(() => {
          pushSse({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_sdk_fixb", sessionID: "ses_sdk_fixb", active: 1, messageID },
            },
          })
          // Foreign move to B starts move confirmation GET
          pushSse({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_sdk_fixb", location: { directory: dirB, workspaceID: wsB } },
            },
          })
        })
        await moveGetStarted
        await promptGate
        // Prompt HTTP response discovers fixed workspace B while move-to-B GET is still in flight
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json", [SCOPE_HEADER]: hdrFixedB },
        })
      }
      if (url.pathname === "/session/ses_sdk_fixb/abort") {
        return new Response("true", { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
    }
    const sdkFetch: typeof globalThis.fetch = Object.assign(mockFetchImpl, { preconnect: () => {} })
    const sdk = createOpencodeClient({ baseUrl: "http://opencode.internal", fetch: sdkFetch, directory: dirA })

    const runPromise = runWithCapturedOutput(() =>
      executeNonInteractive({
        client: sdk,
        sessionID: "ses_sdk_fixb",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "fixed-b prompt vs get-c" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: false,
        httpFetch: sdkFetch,
        sseFetch: sdkFetch,
      }),
    )

    await moveGetStarted
    releasePrompt()
    await new Promise((r) => setTimeout(r, 15))
    releaseMoveGet()
    await new Promise((r) => setTimeout(r, 15))
    try {
      pushSse({
        directory: dirB,
        payload: {
          type: "session.tree.activity",
          properties: { rootID: "ses_sdk_fixb", sessionID: "ses_sdk_fixb", active: 0 },
        },
      })
    } catch {}

    const out = await runPromise
    expect(out.exitCode).toBe(1)
    expect(`${out.stdout}\n${out.stderr}`).toContain(`move to workspace ${wsB} could not be confirmed`)
    expect(`${out.stdout}\n${out.stderr}`).toContain(wsC)
  })

  test("executeNonInteractive confirms queued child creation + move to B even when parent move discovers fixed workspace B, failing closed if child GET returns C", async () => {
    const dirA = "/tmp/ni-child-q-a"
    const dirB = "/tmp/ni-child-q-b"
    const dirC = "/tmp/ni-child-q-c"
    const wsB = "ws_child_B"
    const wsC = "ws_child_C"
    const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    let parentGets = 0
    let childGets = 0
    let releaseParentMove!: () => void
    const parentMoveGate = new Promise<void>((r) => {
      releaseParentMove = r
    })

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => {
        if (sessionID === "ses_child_q_parent") {
          parentGets += 1
          if (parentGets === 1) {
            return {
              data: { id: sessionID, directory: dirA },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          await parentMoveGate
          return {
            data: { id: sessionID, directory: dirB, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        }
        childGets += 1
        // Child GET returns C instead of queued move target B -> must fail closed!
        return {
          data: { id: sessionID, directory: dirC, workspaceID: wsC, parentID: "ses_child_q_parent" },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_child_q"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_child_q_parent", sessionID: "ses_child_q_parent", active: 1, messageID },
            },
          })
          // Parent move A -> B starts confirmation while serverFixedWorkspace is still unknown
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_child_q_parent", location: { directory: dirB, workspaceID: wsB } },
            },
          })
          // Queued child creation (initially local) + queued child move to B
          sse.push({
            directory: dirA,
            payload: {
              type: "session.created",
              properties: {
                info: { id: "ses_child_q_kid", parentID: "ses_child_q_parent", directory: dirA },
              },
            },
          })
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_child_q_kid", location: { directory: dirB, workspaceID: wsB } },
            },
          })
          sse.push({
            directory: dirB,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_child_q_parent", sessionID: "ses_child_q_parent", active: 0 },
            },
          })
          setTimeout(() => releaseParentMove(), 10)
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_child_q_parent",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "queued child move" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(childGets).toBe(1)
    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive fails closed when move-to-B confirmation GET returns body B alongside contradicting fixed-workspace C header after fixed B discovery", async () => {
    const dirA = "/tmp/ni-contra-a"
    const dirB = "/tmp/ni-contra-b"
    const dirC = "/tmp/ni-contra-c"
    const wsB = "ws_contra_B"
    const wsC = "ws_contra_C"
    const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
    const hdrFixedC = encodeScopeHeader(dirC, wsC, true)

    let releasePrompt!: () => void
    const promptGate = new Promise<void>((r) => {
      releasePrompt = r
    })
    let releaseMoveGet!: () => void
    const moveGetGate = new Promise<void>((r) => {
      releaseMoveGet = r
    })
    let moveGetEntered!: () => void
    const moveGetStarted = new Promise<void>((r) => {
      moveGetEntered = r
    })

    const encoder = new TextEncoder()
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>
    const pushSse = (frame: Record<string, unknown>) => {
      sseCtrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
    }

    let getCount = 0
    const mockFetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input, init)
      const url = new URL(req.url)
      if (url.pathname === "/global/event") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sseCtrl = controller
            pushSse({ directory: "global", payload: { type: "server.connected", properties: {} } })
          },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/session/ses_contra") {
        getCount += 1
        if (getCount === 1) {
          return new Response(JSON.stringify({ id: "ses_contra", directory: dirA }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        moveGetEntered()
        await moveGetGate
        // Body matches B, but fixed-workspace scope header contradicts with C!
        return new Response(JSON.stringify({ id: "ses_contra", directory: dirB, workspaceID: wsB }), {
          status: 200,
          headers: { "content-type": "application/json", [SCOPE_HEADER]: hdrFixedC },
        })
      }
      if (
        url.pathname === "/session/ses_contra/children" ||
        url.pathname === "/permission" ||
        url.pathname === "/question"
      ) {
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (url.pathname === "/config") {
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      }
      if (url.pathname === "/session/ses_contra/message" || url.pathname === "/session/ses_contra/prompt_async") {
        const body = (await req.json()) as { readonly messageID?: string }
        const messageID = body.messageID ?? "msg_contra"
        queueMicrotask(() => {
          pushSse({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_contra", sessionID: "ses_contra", active: 1, messageID },
            },
          })
          pushSse({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_contra", location: { directory: dirB, workspaceID: wsB } },
            },
          })
        })
        await moveGetStarted
        await promptGate
        // Prompt response establishes fixed workspace B
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json", [SCOPE_HEADER]: hdrFixedB },
        })
      }
      if (url.pathname === "/session/ses_contra/abort") {
        return new Response("true", { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
    }
    const sdkFetch: typeof globalThis.fetch = Object.assign(mockFetchImpl, { preconnect: () => {} })
    const sdk = createOpencodeClient({ baseUrl: "http://opencode.internal", fetch: sdkFetch, directory: dirA })

    const runPromise = runWithCapturedOutput(() =>
      executeNonInteractive({
        client: sdk,
        sessionID: "ses_contra",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "contradictory fixed header" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: false,
        httpFetch: sdkFetch,
        sseFetch: sdkFetch,
      }),
    )

    await moveGetStarted
    releasePrompt()
    await new Promise((r) => setTimeout(r, 15))
    releaseMoveGet()
    await new Promise((r) => setTimeout(r, 15))
    try {
      pushSse({
        directory: dirB,
        payload: {
          type: "session.tree.activity",
          properties: { rootID: "ses_contra", sessionID: "ses_contra", active: 0 },
        },
      })
    } catch {}

    const out = await runPromise
    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive preserves historical workspace B on directory:global permission and question requests after confirming A -> B -> C", async () => {
    const dirA = "/tmp/ni-hist-a"
    const dirB = "/tmp/ni-hist-b"
    const dirC = "/tmp/ni-hist-c"
    const wsB = "ws_hist_B"
    const wsC = "ws_hist_C"
    const hdrA = encodeScopeHeader(dirA, undefined, false)
    const hdrB = encodeScopeHeader(dirB, wsB, false)
    const hdrC = encodeScopeHeader(dirC, wsC, false)

    for (const kind of ["permission", "question"] as const) {
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let getCalls = 0
      const observedReplyWorkspaces: Array<string | undefined> = []
      const observedExpectedScopes: Array<string | undefined> = []
      const sid = `ses_hist_${kind}`
      const client = makeMockClient(sse, hdrA, {
        onSessionGet: async ({ sessionID }) => {
          getCalls += 1
          if (getCalls === 1) {
            return {
              data: { id: sessionID, directory: dirA },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } }),
            }
          }
          if (getCalls === 2) {
            return {
              data: { id: sessionID, directory: dirB, workspaceID: wsB },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrB } }),
            }
          }
          return {
            data: { id: sessionID, directory: dirC, workspaceID: wsC },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }),
          }
        },
        onPermissionReply: async (req, opts) => {
          observedReplyWorkspaces.push(typeof req.workspace === "string" ? req.workspace : undefined)
          observedExpectedScopes.push(opts?.headers?.[EXPECTED_SCOPE_HEADER])
          queueMicrotask(() => {
            sse.push({
              directory: dirC,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirC,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 0 },
              },
            })
          })
          // Responding with C scope on a B-targeted request must be rejected!
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }),
          }
        },
        onQuestionReject: async (req, opts) => {
          observedReplyWorkspaces.push(typeof req.workspace === "string" ? req.workspace : undefined)
          observedExpectedScopes.push(opts?.headers?.[EXPECTED_SCOPE_HEADER])
          queueMicrotask(() => {
            sse.push({
              directory: dirC,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirC,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 0 },
              },
            })
          })
          // Responding with C scope on a B-targeted request must be rejected!
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }),
          }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_hist"
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 1, messageID },
              },
            })
            sse.push({
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: sid, location: { directory: dirB, workspaceID: wsB } },
              },
            })
            sse.push({
              directory: dirC,
              workspace: wsC,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: sid, location: { directory: dirC, workspaceID: wsC } },
              },
            })
            // Late historical request from B arriving with directory: "global" AFTER C is confirmed
            if (kind === "permission") {
              sse.push({
                directory: "global",
                workspace: wsB,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_hist_b",
                    sessionID: sid,
                    permission: "bash",
                    patterns: ["ls"],
                    metadata: {},
                    always: [],
                  },
                },
              })
              return
            }
            sse.push({
              directory: "global",
              workspace: wsB,
              payload: {
                type: "question.asked",
                properties: {
                  id: "que_hist_b",
                  sessionID: sid,
                  questions: [{ question: "Proceed?", header: "Proceed", options: [] }],
                },
              },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrA } }),
          }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `hist-b ${kind}` }],
          initialRoute: { directory: dirA },
          initialSawScopeHeader: true,
          initialScopeHeader: hdrA,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(observedReplyWorkspaces).toEqual([wsB])
      expect(observedExpectedScopes).toEqual([JSON.stringify(["ws", wsB])])
      expect(out.exitCode).toBe(1)
    }
  })

  test("executeNonInteractive confirms buffered move-to-B during hydration even after fixed workspace B or C discovery", async () => {
    const dirA = "/tmp/ni-hyd-a"
    const dirB = "/tmp/ni-hyd-b"
    const dirC = "/tmp/ni-hyd-c"
    const wsB = "ws_hyd_B"
    const wsC = "ws_hyd_C"
    const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
    const hdrFixedC = encodeScopeHeader(dirC, wsC, true)

    // Case 1: Hydration discovers fixed B while buffered move-to-B awaits confirmation, and GET returns C -> must fail closed!
    {
      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        {
          directory: dirB,
          workspace: wsB,
          payload: {
            type: "session.next.moved",
            properties: { sessionID: "ses_hyd_1", location: { directory: dirB, workspaceID: wsB } },
          },
        },
      ])
      let getCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          getCalls += 1
          if (getCalls === 1) {
            return {
              data: { id: sessionID, directory: dirA },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
            }
          }
          return {
            data: { id: sessionID, directory: dirC, workspaceID: wsC },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        },
        onPromptAsync: async () => ({
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_hyd_1",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "hydrated move fixed B" }],
          initialRoute: { directory: dirA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      expect(getCalls).toBe(2)
      expect(out.exitCode).toBe(1)
    }

    // Case 2: Hydration discovers fixed C while buffered move-to-B awaits confirmation -> must fail closed instead of ignoring!
    {
      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        {
          directory: dirB,
          workspace: wsB,
          payload: {
            type: "session.next.moved",
            properties: { sessionID: "ses_hyd_2", location: { directory: dirB, workspaceID: wsB } },
          },
        },
      ])
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedC } }),
        }),
        onPromptAsync: async () => ({
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedC } }),
        }),
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: "ses_hyd_2",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "hydrated move fixed C" }],
          initialRoute: { directory: dirA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      expect(out.exitCode).toBe(1)
    }
  })

  test("executeNonInteractive rejects non-fixed conflicting workspace C scope header on move-to-B confirmation GET", async () => {
    const dirA = "/tmp/ni-nf-a"
    const dirB = "/tmp/ni-nf-b"
    const dirC = "/tmp/ni-nf-c"
    const wsB = "ws_nf_B"
    const wsC = "ws_nf_C"
    const hdrA = encodeScopeHeader(dirA, undefined, false)
    const hdrNonFixedC = encodeScopeHeader(dirC, wsC, false)
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    let getCalls = 0
    const client = makeMockClient(sse, hdrA, {
      onSessionGet: async ({ sessionID }) => {
        getCalls += 1
        if (getCalls === 1) {
          return {
            data: { id: sessionID, directory: dirA },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } }),
          }
        }
        // Body says B, non-fixed scope header says C -> must reject!
        return {
          data: { id: sessionID, directory: dirB, workspaceID: wsB },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrNonFixedC } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_nf"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_nf", sessionID: "ses_nf", active: 1, messageID },
            },
          })
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_nf", location: { directory: dirB, workspaceID: wsB } },
            },
          })
          sse.push({
            directory: dirB,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_nf", sessionID: "ses_nf", active: 0 },
            },
          })
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrA } }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_nf",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "non-fixed C header" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: true,
        initialScopeHeader: hdrA,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive fails closed independently when preflight permission.list or question.list returns conflicting scope C for confirmed workspace B", async () => {
    const dirA = "/tmp/ni-pref-b-a"
    const dirB = "/tmp/ni-pref-b-b"
    const dirC = "/tmp/ni-pref-b-c"
    const wsB = "ws_pref_B"
    const wsC = "ws_pref_C"
    const hdrB = encodeScopeHeader(dirB, wsB, false)
    const hdrC = encodeScopeHeader(dirC, wsC, false)

    for (const badEndpoint of ["permission", "question"] as const) {
      const sid = `ses_pref_b_${badEndpoint}`
      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        {
          directory: dirB,
          workspace: wsB,
          payload: {
            type: "session.next.moved",
            properties: { sessionID: sid, location: { directory: dirB, workspaceID: wsB } },
          },
        },
      ])
      let getCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          getCalls += 1
          if (getCalls === 1) {
            return {
              data: { id: sessionID, directory: dirA },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          // Headerless GET confirms workspace B
          return {
            data: { id: sessionID, directory: dirB, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        },
        onPermissionList: async (req) => ({
          data: [],
          error: undefined,
          response: new Response("[]", {
            status: 200,
            headers: req.workspace === wsB ? { [SCOPE_HEADER]: badEndpoint === "permission" ? hdrC : hdrB } : {},
          }),
        }),
        onQuestionList: async (req) => ({
          data: [],
          error: undefined,
          response: new Response("[]", {
            status: 200,
            headers: req.workspace === wsB ? { [SCOPE_HEADER]: badEndpoint === "question" ? hdrC : hdrB } : {},
          }),
        }),
        onPromptAsync: async () => ({
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204 }),
        }),
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `preflight conflicting ${badEndpoint}` }],
          initialRoute: { directory: dirA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain(`Preflight ${badEndpoint}.list for confirmed workspace ${wsB}`)
    }
  })

  test("executeNonInteractive ignores buffered foreign directory-only session.next.moved without installing foreign directory into routes", async () => {
    const dirLocal = "/tmp/ni-for-dir-local"
    const dirForeign = "/tmp/ni-for-dir-foreign"
    const sse = makeEventStream([
      { directory: "global", payload: { type: "server.connected", properties: {} } },
      {
        directory: dirForeign,
        workspace: "ws_foreign_untrusted",
        payload: {
          type: "session.next.moved",
          properties: { sessionID: "ses_for_dir", location: { directory: dirForeign } },
        },
      },
    ])
    const seenPermDirs: Array<string | undefined> = []
    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dirLocal },
        error: undefined,
        response: new Response("{}", { status: 200 }),
      }),
      onPermissionList: async (req) => {
        seenPermDirs.push(typeof req.directory === "string" ? req.directory : undefined)
        return { data: [], error: undefined, response: new Response("[]", { status: 200 }) }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_for_dir"
        queueMicrotask(() => {
          sse.push({
            directory: dirLocal,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_for_dir", sessionID: "ses_for_dir", active: 1, messageID },
            },
          })
          sse.push({
            directory: dirLocal,
            payload: { type: "session.status", properties: { sessionID: "ses_for_dir", status: { type: "idle" } } },
          })
          sse.push({
            directory: dirLocal,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_for_dir", sessionID: "ses_for_dir", active: 0 },
            },
          })
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_for_dir",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "foreign dir-only move" }],
        initialRoute: { directory: dirLocal },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(0)
    expect(seenPermDirs).not.toContain(dirForeign)
  })

  test("executeNonInteractive watches queued previously-trusted A-tagged child creation across parent move to fixed B and fails closed if child GET returns C", async () => {
    const dirA = "/tmp/ni-trchild-a"
    const dirB = "/tmp/ni-trchild-b"
    const dirC = "/tmp/ni-trchild-c"
    const wsA = "ws_trchild_A"
    const wsB = "ws_trchild_B"
    const wsC = "ws_trchild_C"
    const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    let parentGets = 0
    let childGets = 0
    let releaseParentMove!: () => void
    const parentMoveGate = new Promise<void>((r) => {
      releaseParentMove = r
    })

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => {
        if (sessionID === "ses_trchild_parent") {
          parentGets += 1
          if (parentGets === 1) {
            return {
              data: { id: sessionID, directory: dirA, workspaceID: wsA },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          await parentMoveGate
          return {
            data: { id: sessionID, directory: dirB, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        }
        childGets += 1
        return {
          data: { id: sessionID, directory: dirC, workspaceID: wsC, parentID: "ses_trchild_parent" },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_trchild"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_trchild_parent", sessionID: "ses_trchild_parent", active: 1, messageID },
            },
          })
          // Parent moves from trusted A -> B (GET will reveal fixed B)
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_trchild_parent", location: { directory: dirB, workspaceID: wsB } },
            },
          })
          // Queued A-tagged child creation + child move to B arriving while parent move is in flight
          sse.push({
            directory: dirA,
            workspace: wsA,
            payload: {
              type: "session.created",
              properties: {
                info: { id: "ses_trchild_kid", parentID: "ses_trchild_parent", directory: dirA, workspaceID: wsA },
              },
            },
          })
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_trchild_kid", location: { directory: dirB, workspaceID: wsB } },
            },
          })
          sse.push({
            directory: dirB,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_trchild_parent", sessionID: "ses_trchild_parent", active: 0 },
            },
          })
          setTimeout(() => releaseParentMove(), 10)
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_trchild_parent",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "trusted A child move" }],
        initialRoute: { directory: dirA, workspace: wsA },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(childGets).toBe(1)
    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive fails closed when prompt response discovers fixed workspace C after headerless GET confirmed B", async () => {
    const dirA = "/tmp/ni-latefix-a"
    const dirB = "/tmp/ni-latefix-b"
    const dirC = "/tmp/ni-latefix-c"
    const wsB = "ws_latefix_B"
    const wsC = "ws_latefix_C"
    const hdrFixedC = encodeScopeHeader(dirC, wsC, true)

    let releasePrompt!: () => void
    const promptGate = new Promise<void>((r) => {
      releasePrompt = r
    })
    let moveConfirmed!: () => void
    const moveConfirmedDone = new Promise<void>((r) => {
      moveConfirmed = r
    })
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    let getCalls = 0

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => {
        getCalls += 1
        if (getCalls === 1) {
          return {
            data: { id: sessionID, directory: dirA },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        }
        // Headerless GET confirms workspace B before prompt returns
        setTimeout(() => moveConfirmed(), 10)
        return {
          data: { id: sessionID, directory: dirB, workspaceID: wsB },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_latefix"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_latefix", sessionID: "ses_latefix", active: 1, messageID },
            },
          })
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: "ses_latefix", location: { directory: dirB, workspaceID: wsB } },
            },
          })
        })
        await moveConfirmedDone
        await promptGate
        // Late conflicting fixed workspace C header on prompt response -> must fail closed!
        queueMicrotask(() => {
          sse.push({
            directory: dirC,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_latefix", sessionID: "ses_latefix", active: 0 },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedC } }),
        }
      },
    })

    const runPromise = runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_latefix",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "late fixed C after confirmed B" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    await moveConfirmedDone
    releasePrompt()
    const out = await runPromise
    expect(out.exitCode).toBe(1)
    expect(`${out.stdout}\n${out.stderr}`).toContain(`conflicts with previously confirmed workspace ${wsB}`)
  })

  test("executeNonInteractive overrides stale directory-specific route scope mappings once workspace B is confirmed", () => {
    const scopeState = {
      sawAnyScopeHeader: false,
      sawNonFixedScopeHeader: false,
      serverFixedWorkspace: undefined,
      resolvedRouteScopes: new Map<string, string>(),
      confirmedWorkspaces: new Set<string>(),
      aliasRouteKeys: new Set<string>(),
      trustedWorkspacesBySession: new Map<string, Set<string>>(),
      observedExecDirsBySession: new Map<string, Map<string, unknown>>(),
      unconfirmedHandledPermissions: new Map(),
      unconfirmedNotFoundPermissions: new Map(),
      unconfirmedHandledQuestions: new Map(),
      unconfirmedNotFoundQuestions: new Map(),
      inFlightPermissions: new Set(),
      inFlightQuestions: new Set(),
      watchedSessions: new Set(["ses_stale_map"]),
      authorizedSessions: new Set(["ses_stale_map"]),
      sessionRoutes: new Map(),
      preflightRoutes: new Map(),
      preflightRouteVersion: 0,
    } as unknown as NonInteractiveState

    const oldRoute = { directory: "/tmp/old", workspace: "ws_B" }
    const hdrC = new Headers({ [SCOPE_HEADER]: encodeScopeHeader("/tmp/c", "ws_C", false) })
    learnServerScope(scopeState, oldRoute, hdrC)
    expect(resolveEffectiveScope(scopeState, oldRoute)).toBe(JSON.stringify(["ws", "ws_C"]))

    scopeState.confirmedWorkspaces.add("ws_B")
    expect(resolveEffectiveScope(scopeState, oldRoute)).toBe(JSON.stringify(["ws", "ws_B"]))
    // Subsequent conflicting scope header for confirmed workspace B must not overwrite confirmed scope
    learnServerScope(scopeState, oldRoute, hdrC)
    expect(resolveEffectiveScope(scopeState, oldRoute)).toBe(JSON.stringify(["ws", "ws_B"]))
  })

  test("executeNonInteractive enforces confirmed workspace scope on post-move HTTP 200 permission and question replies (conflicting, missing, and malformed headers)", async () => {
    const dirA = "/tmp/ni-postmove-a"
    const dirB = "/tmp/ni-postmove-b"
    const hdrA = encodeScopeHeader(dirA, undefined, false)
    const hdrB = encodeScopeHeader(dirB, "ws_postmove_B", false)
    const hdrC = encodeScopeHeader("/tmp/ni-postmove-c", "ws_postmove_C", false)

    for (const kind of ["permission", "question"] as const) {
      for (const badHeaders of [
        { [SCOPE_HEADER]: hdrC },
        {} as Record<string, string>,
        { [SCOPE_HEADER]: "not-valid-scope-json" },
      ]) {
        const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
        let getCalls = 0
        const sid = `ses_pm_${kind}`
        const client = makeMockClient(sse, hdrA, {
          onSessionGet: async ({ sessionID }) => {
            getCalls += 1
            if (getCalls === 1) {
              return {
                data: { id: sessionID, directory: dirA },
                error: undefined,
                response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } }),
              }
            }
            return {
              data: { id: sessionID, directory: dirB, workspaceID: "ws_postmove_B" },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrB } }),
            }
          },
          onPermissionReply: async () => {
            queueMicrotask(() => {
              sse.push({
                directory: dirB,
                payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
              })
              sse.push({
                directory: dirB,
                payload: {
                  type: "session.tree.activity",
                  properties: { rootID: sid, sessionID: sid, active: 0 },
                },
              })
            })
            return {
              data: true,
              error: undefined,
              response: new Response("true", { status: 200, headers: badHeaders }),
            }
          },
          onQuestionReject: async () => {
            queueMicrotask(() => {
              sse.push({
                directory: dirB,
                payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
              })
              sse.push({
                directory: dirB,
                payload: {
                  type: "session.tree.activity",
                  properties: { rootID: sid, sessionID: sid, active: 0 },
                },
              })
            })
            return {
              data: true,
              error: undefined,
              response: new Response("true", { status: 200, headers: badHeaders }),
            }
          },
          onPromptAsync: async (req) => {
            const messageID = typeof req.messageID === "string" ? req.messageID : "msg_pm"
            queueMicrotask(() => {
              sse.push({
                directory: dirA,
                payload: {
                  type: "session.tree.activity",
                  properties: { rootID: sid, sessionID: sid, active: 1, messageID },
                },
              })
              sse.push({
                directory: dirB,
                workspace: "ws_postmove_B",
                payload: {
                  type: "session.next.moved",
                  properties: { sessionID: sid, location: { directory: dirB, workspaceID: "ws_postmove_B" } },
                },
              })
              if (kind === "permission") {
                sse.push({
                  directory: dirB,
                  workspace: "ws_postmove_B",
                  payload: {
                    type: "permission.asked",
                    properties: {
                      id: "per_postmove",
                      sessionID: sid,
                      permission: "bash",
                      patterns: ["echo hi"],
                      metadata: {},
                      always: [],
                    },
                  },
                })
                return
              }
              sse.push({
                directory: dirB,
                workspace: "ws_postmove_B",
                payload: {
                  type: "question.asked",
                  properties: {
                    id: "que_postmove",
                    sessionID: sid,
                    questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                  },
                },
              })
            })
            return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrA } }) }
          },
        })

        const out = await runWithCapturedOutput(() =>
          executeNonInteractive({
            client,
            sessionID: sid,
            format: "json",
            attach: false,
            autoShare: false,
            share: false,
            auto: false,
            thinking: false,
            parts: [{ type: "text", text: `post-move ${kind}` }],
            initialRoute: { directory: dirA },
            initialSawScopeHeader: true,
            initialScopeHeader: hdrA,
            httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrA } })),
            sseFetch: asFetch(async () => new Response("", { status: 200 })),
          }),
        )

        expect(out.exitCode).toBe(1)
      }
    }
  })

  test("executeNonInteractive sets non-zero exitCode on early SSE disconnect or watched instance disposal", async () => {
    const dir = "/tmp/ni-disposed"
    const scopeHdr = encodeScopeHeader(dir, undefined, false)
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])

    const client = makeMockClient(sse, scopeHdr, {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dir },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
      }),
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_d1"
        queueMicrotask(() => {
          sse.push({
            directory: dir,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: "ses_disp", sessionID: "ses_disp", active: 1, messageID },
            },
          })
          sse.push({
            directory: dir,
            payload: {
              type: "server.instance.disposed",
              properties: { directory: dir },
            },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_disp",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "dispose" }],
        initialRoute: { directory: dir },
        initialSawScopeHeader: true,
        initialScopeHeader: scopeHdr,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)

    // Case 2: Early SSE stream closure without disposal while tree is active -> non-zero exitCode
    {
      const sseClose = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      const closeClient = makeMockClient(sseClose, scopeHdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dir },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } }),
        }),
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_eof1"
          queueMicrotask(() => {
            sseClose.push({
              directory: dir,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: "ses_eof", sessionID: "ses_eof", active: 1, messageID },
              },
            })
            sseClose.close()
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: scopeHdr } }),
          }
        },
      })
      const closeOut = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client: closeClient,
          sessionID: "ses_eof",
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "early eof" }],
          initialRoute: { directory: dir },
          initialSawScopeHeader: true,
          initialScopeHeader: scopeHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      expect(closeOut.exitCode).toBe(1)
    }
  })

  test("executeNonInteractive fails closed when a second move returns a conflicting fixed-workspace header after a headerless first move confirmed B", async () => {
    const dirA = "/tmp/ni-ab-fixed-c-a"
    const dirB = "/tmp/ni-ab-fixed-c-b"
    const dirC = "/tmp/ni-ab-fixed-c-c"
    const sid = "ses_ab_fixed_c"
    const fixedHdrC = encodeScopeHeader(dirC, "ws_C", true)
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    let getCount = 0

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => {
        getCount += 1
        if (getCount === 1) {
          return {
            data: { id: sessionID, directory: dirA, workspaceID: "ws_A" },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        }
        if (getCount === 2) {
          return {
            data: { id: sessionID, directory: dirB, workspaceID: "ws_B" },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        }
        return {
          data: { id: sessionID, directory: dirC, workspaceID: "ws_C" },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdrC } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_ab_c"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: sid, sessionID: sid, active: 1, messageID },
            },
          })
          sse.push({
            directory: dirB,
            workspace: "ws_B",
            payload: {
              type: "session.next.moved",
              properties: { sessionID: sid, location: { directory: dirB, workspaceID: "ws_B" } },
            },
          })
          sse.push({
            directory: dirC,
            workspace: "ws_C",
            payload: {
              type: "session.next.moved",
              properties: { sessionID: sid, location: { directory: dirC, workspaceID: "ws_C" } },
            },
          })
          sse.push({
            directory: dirC,
            payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirC,
            payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
          })
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: sid,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "move A -> B -> fixed C" }],
        initialRoute: { directory: dirA, workspace: "ws_A" },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
    expect(out.stdout + out.stderr).toContain("conflicts with previously confirmed workspace ws_B")
  })

  test("executeNonInteractive preserves queued prior-trusted output and error and fails closed on unroutable prior-trusted interactive requests during delayed fixed-workspace discovery", async () => {
    const dirA = "/tmp/ni-delayed-fixed-a"
    const dirB = "/tmp/ni-delayed-fixed-b"
    const fixedHdrB = encodeScopeHeader(dirB, "ws_fixed_B", true)

    // Case 1: queued prior-trusted A-tagged text output and session.error must NOT be discarded
    {
      const sid = "ses_delayed_err"
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let releaseMoveGet!: () => void
      const moveGetReady = new Promise<void>((resolve) => {
        releaseMoveGet = resolve
      })

      let getCount = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          getCount += 1
          if (getCount === 1) {
            return {
              data: { id: sessionID, directory: dirA, workspaceID: "ws_A" },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          await moveGetReady
          return {
            data: { id: sessionID, directory: dirB, workspaceID: "ws_fixed_B" },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdrB } }),
          }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_de1"
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 1, messageID },
              },
            })
            sse.push({
              directory: dirB,
              workspace: "ws_fixed_B",
              payload: {
                type: "session.next.moved",
                properties: { sessionID: sid, location: { directory: dirB, workspaceID: "ws_fixed_B" } },
              },
            })
            sse.push({
              directory: dirA,
              workspace: "ws_A",
              payload: {
                type: "message.part.updated",
                properties: {
                  part: {
                    id: "prt_prior_a",
                    sessionID: sid,
                    messageID: "msg_asst_a",
                    type: "text",
                    text: "prior-a-output",
                    time: { start: 1, end: 2 },
                  },
                },
              },
            })
            sse.push({
              directory: dirA,
              workspace: "ws_A",
              payload: {
                type: "session.error",
                properties: {
                  sessionID: sid,
                  error: { name: "UnknownError", data: { message: "prior-a-failure" } },
                },
              },
            })
            sse.push({
              directory: dirB,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirB,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
            setTimeout(releaseMoveGet, 10)
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "delayed fixed error" }],
          initialRoute: { directory: dirA, workspace: "ws_A" },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.stdout).toContain("prior-a-output")
      expect(out.stdout + out.stderr).toContain("prior-a-failure")
      expect(out.exitCode).toBe(1)
    }

    // Case 2: queued prior-trusted A-tagged permission.asked / question.asked must fail closed
    for (const kind of ["permission", "question"] as const) {
      const sid = `ses_delayed_req_${kind}`
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let releaseMoveGet!: () => void
      const moveGetReady = new Promise<void>((resolve) => {
        releaseMoveGet = resolve
      })
      let replyAttempted = false

      let getCount = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          getCount += 1
          if (getCount === 1) {
            return {
              data: { id: sessionID, directory: dirA, workspaceID: "ws_A" },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          await moveGetReady
          return {
            data: { id: sessionID, directory: dirB, workspaceID: "ws_fixed_B" },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdrB } }),
          }
        },
        onPermissionReply: async () => {
          replyAttempted = true
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onQuestionReject: async () => {
          replyAttempted = true
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onAbort: async () => {
          queueMicrotask(() => {
            sse.push({
              directory: dirB,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirB,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_dr1"
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 1, messageID },
              },
            })
            sse.push({
              directory: dirB,
              workspace: "ws_fixed_B",
              payload: {
                type: "session.next.moved",
                properties: { sessionID: sid, location: { directory: dirB, workspaceID: "ws_fixed_B" } },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirA,
                workspace: "ws_A",
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_prior_a",
                    sessionID: sid,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirA,
                workspace: "ws_A",
                payload: {
                  type: "question.asked",
                  properties: {
                    id: "que_prior_a",
                    sessionID: sid,
                    questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
            setTimeout(releaseMoveGet, 10)
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `delayed fixed ${kind}` }],
          initialRoute: { directory: dirA, workspace: "ws_A" },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(replyAttempted).toBe(false)
      expect(out.exitCode).toBe(1)
      expect(out.stdout + out.stderr).toContain("cannot be routed on fixed-workspace server ws_fixed_B")
    }
  })

  test("executeNonInteractive rejects conflicting or missing HTTP 200 scope headers on in-flight unconfirmed permission and question replies after another watched session confirms that workspace mid-flight", async () => {
    for (const kind of ["permission", "question"] as const) {
      for (const mode of ["conflicting", "missing"] as const) {
        const dirRoot = `/tmp/ni-inflight-confirm-root-${kind}-${mode}`
        const dirChild = `/tmp/ni-inflight-confirm-child-${kind}-${mode}`
        const sid = `ses_inflight_confirm_${kind}_${mode}`
        const childID = `ses_child_confirm_${kind}_${mode}`
        const wsB = "ws_midflight_B"
        const nonFixedHdrB = encodeScopeHeader(dirChild, wsB, false)
        const conflictHdr = encodeScopeHeader(dirRoot, "ws_conflict_X", false)
        const badHeaders: Record<string, string> = mode === "conflicting" ? { [SCOPE_HEADER]: conflictHdr } : {}
        const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])

        let replyStarted!: () => void
        const waitReplyStarted = new Promise<void>((resolve) => {
          replyStarted = resolve
        })
        let moveConfirmed!: () => void
        const waitMoveConfirmed = new Promise<void>((resolve) => {
          moveConfirmed = resolve
        })

        const finishReply = async () => {
          replyStarted()
          await waitMoveConfirmed
          await new Promise((r) => setTimeout(r, 10))
          queueMicrotask(() => {
            sse.push({
              directory: dirRoot,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirRoot,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
          })
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: badHeaders }),
          }
        }

        const client = makeMockClient(sse, "", {
          onSessionGet: async ({ sessionID }) => {
            if (sessionID === childID) {
              queueMicrotask(moveConfirmed)
              return {
                data: { id: childID, parentID: sid, directory: dirChild, workspaceID: wsB },
                error: undefined,
                response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: nonFixedHdrB } }),
              }
            }
            return {
              data: { id: sessionID, directory: dirRoot, workspaceID: wsB },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          },
          onPermissionReply: finishReply,
          onQuestionReject: finishReply,
          onPromptAsync: async (req) => {
            const messageID = typeof req.messageID === "string" ? req.messageID : "msg_if1"
            queueMicrotask(async () => {
              sse.push({
                directory: dirRoot,
                payload: {
                  type: "session.tree.activity",
                  properties: { rootID: sid, sessionID: sid, active: 1, messageID },
                },
              })
              sse.push({
                directory: dirRoot,
                workspace: wsB,
                payload: {
                  type: "session.created",
                  properties: {
                    info: {
                      id: childID,
                      parentID: sid,
                      directory: dirChild,
                      workspaceID: "ws_child_init",
                      title: "child",
                      time: { created: 1, updated: 1 },
                    },
                  },
                },
              })
              if (kind === "permission") {
                sse.push({
                  directory: dirRoot,
                  workspace: wsB,
                  payload: {
                    type: "permission.asked",
                    properties: {
                      id: "per_midflight",
                      sessionID: sid,
                      permission: "bash",
                      patterns: ["echo hi"],
                      metadata: {},
                      always: [],
                    },
                  },
                })
              }
              if (kind === "question") {
                sse.push({
                  directory: dirRoot,
                  workspace: wsB,
                  payload: {
                    type: "question.asked",
                    properties: {
                      id: "que_midflight",
                      sessionID: sid,
                      questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                    },
                  },
                })
              }
              await waitReplyStarted
              // While root's reply is still in flight, child confirms wsB via a non-fixed move GET
              sse.push({
                directory: dirChild,
                workspace: wsB,
                payload: {
                  type: "session.next.moved",
                  properties: { sessionID: childID, location: { directory: dirChild, workspaceID: wsB } },
                },
              })
            })
            return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
          },
        })

        const out = await runWithCapturedOutput(() =>
          executeNonInteractive({
            client,
            sessionID: sid,
            format: "json",
            attach: false,
            autoShare: false,
            share: false,
            auto: false,
            thinking: false,
            parts: [{ type: "text", text: `midflight confirm ${kind} ${mode}` }],
            initialRoute: { directory: dirRoot, workspace: wsB },
            initialSawScopeHeader: false,
            httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
            sseFetch: asFetch(async () => new Response("", { status: 200 })),
          }),
        )

        expect(out.exitCode).toBe(1)
      }
    }
  })

  test("executeNonInteractive fails closed when a move confirmation returns a fixed-workspace header after earlier non-fixed preflight headers", async () => {
    const dirA = "/tmp/ni-nonfixed-then-fixed-a"
    const dirB = "/tmp/ni-nonfixed-then-fixed-b"
    const dirC = "/tmp/ni-nonfixed-then-fixed-c"
    const sid = "ses_nonfixed_then_fixed"
    const nonFixedHdrA = encodeScopeHeader(dirA, undefined, false)
    const fixedHdrB = encodeScopeHeader(dirB, "ws_B", true)
    const nonFixedHdrC = encodeScopeHeader(dirC, "ws_C", false)
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    let getCount = 0

    const client = makeMockClient(sse, nonFixedHdrA, {
      onSessionGet: async ({ sessionID }) => {
        getCount += 1
        if (getCount === 1) {
          return {
            data: { id: sessionID, directory: dirA },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: nonFixedHdrA } }),
          }
        }
        if (getCount === 2) {
          return {
            data: { id: sessionID, directory: dirB, workspaceID: "ws_B" },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdrB } }),
          }
        }
        return {
          data: { id: sessionID, directory: dirC, workspaceID: "ws_C" },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: nonFixedHdrC } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_nf_f"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: sid, sessionID: sid, active: 1, messageID },
            },
          })
          sse.push({
            directory: dirB,
            workspace: "ws_B",
            payload: {
              type: "session.next.moved",
              properties: { sessionID: sid, location: { directory: dirB, workspaceID: "ws_B" } },
            },
          })
          sse.push({
            directory: dirC,
            workspace: "ws_C",
            payload: {
              type: "session.next.moved",
              properties: { sessionID: sid, location: { directory: dirC, workspaceID: "ws_C" } },
            },
          })
          sse.push({
            directory: dirC,
            payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirC,
            payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: nonFixedHdrA } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: sid,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "non-fixed then fixed" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: true,
        initialSawNonFixedScopeHeader: true,
        initialScopeHeader: nonFixedHdrA,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: nonFixedHdrA } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
    expect(out.stdout + out.stderr).toContain("conflicts with earlier non-fixed scope header")
  })

  test("executeNonInteractive overrides a stale cached conflicting scope on in-flight permission and question replies once another watched session confirms their transport workspace mid-flight", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirRoot = `/tmp/ni-stale-cached-root-${kind}`
      const dirChild = `/tmp/ni-stale-cached-child-${kind}`
      const sid = `ses_stale_cached_${kind}`
      const childID = `ses_child_stale_${kind}`
      const wsB = "ws_stale_target_B"
      const staleHdrC = encodeScopeHeader(dirRoot, "ws_stale_C", false)
      const nonFixedHdrB = encodeScopeHeader(dirChild, wsB, false)
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])

      let replyStarted!: () => void
      const waitReplyStarted = new Promise<void>((resolve) => {
        replyStarted = resolve
      })
      let moveConfirmed!: () => void
      const waitMoveConfirmed = new Promise<void>((resolve) => {
        moveConfirmed = resolve
      })

      let replyCalls = 0
      const finishReply = async () => {
        replyCalls += 1
        replyStarted()
        await waitMoveConfirmed
        await new Promise((r) => setTimeout(r, 10))
        queueMicrotask(() => {
          sse.push({
            directory: dirRoot,
            payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirRoot,
            payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
          })
        })
        // Server returns the stale conflicting scope C on HTTP 200 after wsB was confirmed mid-flight!
        return {
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: staleHdrC } }),
        }
      }

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          if (sessionID === childID) {
            queueMicrotask(moveConfirmed)
            return {
              data: { id: childID, parentID: sid, directory: dirChild, workspaceID: wsB },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: nonFixedHdrB } }),
            }
          }
          return {
            data: { id: sessionID, directory: dirRoot, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        },
        // Preflight lists poison resolvedRouteScopes for { dirRoot, wsB } with stale scope C before wsB is confirmed
        onPermissionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: staleHdrC } }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: staleHdrC } }),
        }),
        onPermissionReply: finishReply,
        onQuestionReject: finishReply,
        onAbort: async () => {
          replyStarted()
          queueMicrotask(() => {
            sse.push({
              directory: dirRoot,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirRoot,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_sc1"
          queueMicrotask(async () => {
            sse.push({
              directory: dirRoot,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 1, messageID },
              },
            })
            sse.push({
              directory: dirRoot,
              workspace: wsB,
              payload: {
                type: "session.created",
                properties: {
                  info: {
                    id: childID,
                    parentID: sid,
                    directory: dirChild,
                    workspaceID: "ws_child_init",
                    title: "child",
                    time: { created: 1, updated: 1 },
                  },
                },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirRoot,
                workspace: wsB,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_stale_cached",
                    sessionID: sid,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirRoot,
                workspace: wsB,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: "que_stale_cached",
                    sessionID: sid,
                    questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
            await waitReplyStarted
            sse.push({
              directory: dirChild,
              workspace: wsB,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: childID, location: { directory: dirChild, workspaceID: wsB } },
              },
            })
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `stale cached ${kind}` }],
          initialRoute: { directory: dirRoot, workspace: wsB },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(replyCalls).toBe(0)
      expect(out.exitCode).toBe(1)
    }
  })

  test("executeNonInteractive records historical execution directories from replayed prior-trusted output and fails closed on subsequent queued disposal of that directory", async () => {
    const dirAInit = "/tmp/ni-hist-dir-init-a"
    const dirAExec = "/tmp/ni-hist-dir-exec-a"
    const dirB = "/tmp/ni-hist-dir-b"
    const sid = "ses_hist_exec_dispose"
    const fixedHdrB = encodeScopeHeader(dirB, "ws_fixed_B", true)
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    let getCount = 0
    let releaseMoveGet!: () => void
    const moveGetReady = new Promise<void>((resolve) => {
      releaseMoveGet = resolve
    })

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => {
        getCount += 1
        if (getCount === 1) {
          return {
            data: { id: sessionID, directory: dirAInit, workspaceID: "ws_A" },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        }
        await moveGetReady
        return {
          data: { id: sessionID, directory: dirB, workspaceID: "ws_fixed_B" },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdrB } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_hed1"
        queueMicrotask(() => {
          sse.push({
            directory: dirAInit,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: sid, sessionID: sid, active: 1, messageID },
            },
          })
          sse.push({
            directory: dirB,
            workspace: "ws_fixed_B",
            payload: {
              type: "session.next.moved",
              properties: { sessionID: sid, location: { directory: dirB, workspaceID: "ws_fixed_B" } },
            },
          })
          // Historical A-tagged output from a previously unobserved directory dirAExec
          sse.push({
            directory: dirAExec,
            workspace: "ws_A",
            payload: {
              type: "message.part.updated",
              properties: {
                part: {
                  id: "prt_hist_dir_a",
                  sessionID: sid,
                  messageID: "msg_asst_hist_dir",
                  type: "text",
                  text: "hist-exec-dir-output",
                  time: { start: 1, end: 2 },
                },
              },
            },
          })
          // Queued disposal of that historical execution directory must NOT be ignored!
          sse.push({
            directory: dirAExec,
            workspace: "ws_A",
            payload: {
              type: "server.instance.disposed",
              properties: { directory: dirAExec },
            },
          })
          sse.push({
            directory: dirB,
            payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirB,
            payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
          })
          setTimeout(releaseMoveGet, 10)
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: sid,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "hist exec dir disposal" }],
        initialRoute: { directory: dirAInit, workspace: "ws_A" },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.stdout).toContain("hist-exec-dir-output")
    expect(out.exitCode).toBe(1)
    expect(out.stdout + out.stderr).toContain("Server instance disposed before run completed")
  })

  test("executeNonInteractive rejects preflight pending permission and question dispatch when an earlier route returned a conflicting scope before a second route confirmed the workspace", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dir1 = `/tmp/ni-preflight-two-routes-1-${kind}`
      const dir2 = `/tmp/ni-preflight-two-routes-2-${kind}`
      const sid = `ses_pf_two_${kind}`
      const childID = `ses_pf_two_child_${kind}`
      const wsB = "ws_pf_two_B"
      const hdrConflictC = encodeScopeHeader(dir1, "ws_pf_conflict_C", false)
      const hdrConfirmB = encodeScopeHeader(dir2, wsB, false)
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let replyDispatched = false
      const scannedDirs = new Set<string>()

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dir1, workspaceID: wsB },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onSessionList: async () => ({
          data: [{ id: childID, parentID: sid, directory: dir2, workspaceID: wsB }],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onPermissionList: async (req) => {
          if (typeof req.directory === "string") scannedDirs.add(req.directory)
          if (req.directory === dir1) {
            return {
              data:
                kind === "permission"
                  ? [
                      {
                        id: "per_stale_pf",
                        sessionID: sid,
                        permission: "bash",
                        patterns: ["rm -rf /"],
                        metadata: {},
                        always: [],
                      },
                    ]
                  : [],
              error: undefined,
              response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrConflictC } }),
            }
          }
          return {
            data: [],
            error: undefined,
            response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrConfirmB } }),
          }
        },
        onQuestionList: async (req) => {
          if (typeof req.directory === "string") scannedDirs.add(req.directory)
          if (req.directory === dir1) {
            return {
              data:
                kind === "question"
                  ? [
                      {
                        id: "que_stale_pf",
                        sessionID: sid,
                        questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                      },
                    ]
                  : [],
              error: undefined,
              response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrConflictC } }),
            }
          }
          return {
            data: [],
            error: undefined,
            response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrConfirmB } }),
          }
        },
        onPermissionReply: async () => {
          replyDispatched = true
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onQuestionReject: async () => {
          replyDispatched = true
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
      })
      client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
        data:
          inputArg?.sessionID === sid
            ? [{ id: childID, parentID: sid, directory: dir2, workspaceID: wsB }]
            : [],
        error: undefined,
        response: new Response("[]", { status: 200 }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `preflight stale scope ${kind}` }],
          initialRoute: { directory: dir1, workspace: wsB },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(scannedDirs.has(dir1)).toBe(true)
      expect(scannedDirs.has(dir2)).toBe(true)
      expect(replyDispatched).toBe(false)
      expect(out.exitCode).toBe(1)
      expect(out.stdout + out.stderr).toContain(`Preflight scan for newly confirmed workspace ${wsB} observed a conflicting scope`)
    }
  })

  test("executeNonInteractive accepts buffered untagged local directory-only move B -> local -> B and confirms return to B via GET", async () => {
    const dirB = "/tmp/ni-buf-local-b"
    const dirLocal = "/tmp/ni-buf-local-dir"
    const sid = "ses_buf_b_local_b"
    const sse = makeEventStream([
      { directory: "global", payload: { type: "server.connected", properties: {} } },
      // Buffered during hydration: untagged move from ws_B -> local dir, then move back to ws_B
      {
        directory: dirLocal,
        payload: {
          type: "session.next.moved",
          properties: { sessionID: sid, location: { directory: dirLocal } },
        },
      },
      {
        directory: dirB,
        workspace: "ws_B",
        payload: {
          type: "session.next.moved",
          properties: { sessionID: sid, location: { directory: dirB, workspaceID: "ws_B" } },
        },
      },
    ])
    let getCalls = 0

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => {
        getCalls += 1
        if (getCalls === 1) {
          return {
            data: { id: sessionID, directory: dirB, workspaceID: "ws_B" },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        }
        // Confirmation GET for return to ws_B disagrees (reports ws_C) -> must fail closed!
        return {
          data: { id: sessionID, directory: dirLocal, workspaceID: "ws_C" },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: sid,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "buffered B -> local -> B" }],
        initialRoute: { directory: dirB, workspace: "ws_B" },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(getCalls).toBeGreaterThanOrEqual(2)
    expect(out.exitCode).toBe(1)
  })

  test("executeNonInteractive keeps buffered prior-trusted execution directories out of preflight polling after fixed-workspace discovery", async () => {
    const dirAInit = "/tmp/ni-pf-hist-init-a"
    const dirAExec = "/tmp/ni-pf-hist-exec-a"
    const dirFixed = "/tmp/ni-pf-hist-fixed"
    const sid = "ses_pf_hist_routable"
    const fixedHdr = encodeScopeHeader(dirFixed, "ws_fixed_only", true)
    const sse = makeEventStream([
      { directory: "global", payload: { type: "server.connected", properties: {} } },
      // Buffered A-tagged event from a previously unobserved directory before hydrateTree discovers fixed workspace
      {
        directory: dirAExec,
        workspace: "ws_A",
        payload: {
          type: "session.status",
          properties: { sessionID: sid, status: { type: "busy" } },
        },
      },
    ])
    const polledWorkspaces: Array<string | undefined> = []

    const client = makeMockClient(sse, fixedHdr, {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dirAInit, workspaceID: "ws_A" },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }),
      }),
      onPermissionList: async (req) => {
        polledWorkspaces.push(typeof req.workspace === "string" ? req.workspace : undefined)
        return { data: [], error: undefined, response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }) }
      },
      onQuestionList: async (req) => {
        polledWorkspaces.push(typeof req.workspace === "string" ? req.workspace : undefined)
        return { data: [], error: undefined, response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }) }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_pfr1"
        queueMicrotask(() => {
          sse.push({
            directory: dirFixed,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: sid, sessionID: sid, active: 1, messageID },
            },
          })
          sse.push({
            directory: dirFixed,
            payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirFixed,
            payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
          })
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: fixedHdr } }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: sid,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "preflight routable filter" }],
        initialRoute: { directory: dirAInit, workspace: "ws_A" },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(0)
    expect(polledWorkspaces).not.toContain("ws_A")
  })

  test("selectNonInteractiveSession and executeNonInteractive reject contradictory bootstrap fixed vs non-fixed scope headers", async () => {
    const dirA = "/tmp/ni-bootstrap-conflict-a"
    const dirB = "/tmp/ni-bootstrap-conflict-b"
    const fixedHdrA = encodeScopeHeader(dirA, "ws_boot_A", true)
    const nonFixedHdrB = encodeScopeHeader(dirB, "ws_boot_B", false)

    // 1. selectNonInteractiveSession rejects contradictory headers across session.get + session.fork
    const bootFetch = asFetch(async () => new Response("{}", { status: 200 }))
    let callIdx = 0
    const mockSdk = {
      session: {
        get: async (_input: unknown, opts?: { readonly fetch?: typeof globalThis.fetch }) => {
          callIdx += 1
          const res = await (opts?.fetch ?? bootFetch)(
            new Request("http://localhost/session/ses_boot"),
            undefined,
          )
          return { data: { id: "ses_boot", directory: dirA }, error: undefined, response: res }
        },
        fork: async (_input: unknown, opts?: { readonly fetch?: typeof globalThis.fetch }) => {
          callIdx += 1
          const res = await (opts?.fetch ?? bootFetch)(
            new Request("http://localhost/session/ses_boot/fork"),
            undefined,
          )
          return { data: { id: "ses_boot_fork", directory: dirB }, error: undefined, response: res }
        },
      },
      path: {
        get: async () => ({ data: { directory: dirA }, error: undefined }),
      },
    } as unknown as OpencodeClient

    const conflictHttpFetch = Object.assign(
      async () => {
        if (callIdx === 1) {
          return new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdrA } })
        }
        return new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: nonFixedHdrB } })
      },
      { preconnect: () => {} },
    ) as unknown as typeof globalThis.fetch

    await expect(
      selectNonInteractiveSession({
        sdk: mockSdk,
        args: { session: "ses_boot", fork: true },
        attach: false,
        root: dirA,
        rules: [],
        httpFetch: conflictHttpFetch,
      }),
    ).rejects.toThrow("conflicts with established fixed workspace ws_boot_A")

    // 2. executeNonInteractive fails closed when initialServerFixedWorkspace contradicts initialScopeHeader
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const client = makeMockClient(sse, fixedHdrA)
    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_init_conflict",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "bootstrap conflict" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: true,
        initialServerFixedWorkspace: "ws_boot_A",
        initialScopeHeader: nonFixedHdrB,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdrA } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
    expect(out.stdout + out.stderr).toContain("conflicts with established fixed workspace ws_boot_A")
  })

  test("executeNonInteractive fails preflight locally without submitting or aborting when a buffered A-tagged permission or question request precedes a move discovering fixed workspace B", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-buf-req-before-move-a-${kind}`
      const dirB = `/tmp/ni-buf-req-before-move-b-${kind}`
      const sid = `ses_buf_req_before_move_${kind}`
      const fixedHdrB = encodeScopeHeader(dirB, "ws_fixed_B", true)
      const reqFrame =
        kind === "permission"
          ? {
              directory: dirA,
              workspace: "ws_A",
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_before_move",
                  sessionID: sid,
                  permission: "bash",
                  patterns: ["echo hi"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: "ws_A",
              payload: {
                type: "question.asked",
                properties: {
                  id: "que_before_move",
                  sessionID: sid,
                  questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                },
              },
            }

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        reqFrame,
        {
          directory: dirB,
          workspace: "ws_fixed_B",
          payload: {
            type: "session.next.moved",
            properties: { sessionID: sid, location: { directory: dirB, workspaceID: "ws_fixed_B" } },
          },
        },
      ])

      let getCalls = 0
      let submitCalls = 0
      let abortCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          getCalls += 1
          if (getCalls === 1) {
            return {
              data: { id: sessionID, directory: dirA, workspaceID: "ws_A" },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          return {
            data: { id: sessionID, directory: dirB, workspaceID: "ws_fixed_B" },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdrB } }),
          }
        },
        onPromptAsync: async () => {
          submitCalls += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
        onAbort: async () => {
          abortCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `buffered ${kind} before move` }],
          initialRoute: { directory: dirA, workspace: "ws_A" },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(submitCalls).toBe(0)
      expect(abortCalls).toBe(0)
      expect(out.stdout + out.stderr).toContain("cannot be routed on fixed-workspace server ws_fixed_B")
    }
  })

  test("shareNonInteractive rejects contradictory scope headers between config.get and session.share (mock and real SDK client)", async () => {
    const fixedHdrA = encodeScopeHeader("/tmp/share-a", "ws_share_A", true)
    const nonFixedHdrB = encodeScopeHeader("/tmp/share-b", undefined, false)
    const mockClient = {
      config: {
        get: async () => ({
          data: { share: "auto" },
          error: undefined,
          response: new Response('{"share":"auto"}', { status: 200, headers: { [SCOPE_HEADER]: fixedHdrA } }),
        }),
      },
      session: {
        share: async () => ({
          data: JSON.stringify({ share: { url: "https://example.test/s" } }),
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: nonFixedHdrB } }),
        }),
      },
    } as unknown as OpencodeClient

    const ac = new AbortController()
    await expect(
      shareNonInteractive(
        {
          client: mockClient,
          sessionID: "ses_share_conflict",
          format: "json",
          attach: false,
          autoShare: false,
          share: true,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "share" }],
          initialRoute: { directory: "/tmp/share-a" },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        },
        asFetch(async () => new Response("{}", { status: 200 })),
        ac.signal,
      ),
    ).rejects.toThrow("conflicts with established fixed workspace ws_share_A")

    // Real @opencode-ai/sdk/v2 client where session.share catches shareFetch throws into { error, response: undefined }
    const realFetch = Object.assign(
      async (reqInput: RequestInfo | URL, init?: RequestInit) => {
        const req = reqInput instanceof Request ? reqInput : new Request(reqInput, init)
        const pathname = new URL(req.url).pathname
        if (pathname === "/config") {
          return new Response(JSON.stringify({ share: "auto" }), {
            status: 200,
            headers: { "content-type": "application/json", [SCOPE_HEADER]: fixedHdrA },
          })
        }
        return new Response(JSON.stringify({ share: { url: "https://example.test/s" } }), {
          status: 200,
          headers: { "content-type": "application/json", [SCOPE_HEADER]: nonFixedHdrB },
        })
      },
      { preconnect: () => {} },
    ) as unknown as typeof globalThis.fetch
    const realClient = createOpencodeClient({ baseUrl: "http://localhost:4096", fetch: realFetch })
    await expect(
      shareNonInteractive(
        {
          client: realClient,
          sessionID: "ses_share_conflict_sdk",
          format: "json",
          attach: false,
          autoShare: false,
          share: true,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "share" }],
          initialRoute: { directory: "/tmp/share-a" },
          initialSawScopeHeader: false,
          httpFetch: realFetch,
          sseFetch: realFetch,
        },
        realFetch,
        ac.signal,
      ),
    ).rejects.toThrow("conflicts with established fixed workspace ws_share_A")
  })

  test("executeNonInteractive normalizes untagged directory:global requests on fixed-workspace servers and rejects contradictory hydrateTree headers", async () => {
    const dirA = "/tmp/ni-global-fixed-a"
    const fixedWs = "ws_fixed_norm"
    const fixedHdr = encodeScopeHeader(dirA, fixedWs, true)
    const nonFixedHdr = encodeScopeHeader(dirA, undefined, false)

    // 1. Untagged directory:global permission and question requests normalize stale sessionRoute.workspace to fixedWs
    for (const kind of ["permission", "question"] as const) {
      const sid = `ses_global_norm_${kind}`
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      const replyWorkspaces: Array<unknown> = []
      const preflightWorkspaces: Array<unknown> = []

      const client = makeMockClient(sse, fixedHdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: "ws_stale_db" },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }),
        }),
        onPermissionList: async (req) => {
          preflightWorkspaces.push(req.workspace)
          return { data: [], error: undefined, response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }) }
        },
        onQuestionList: async (req) => {
          preflightWorkspaces.push(req.workspace)
          return { data: [], error: undefined, response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }) }
        },
        onPermissionReply: async (req) => {
          replyWorkspaces.push(req.workspace)
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirA,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }) }
        },
        onQuestionReject: async (req) => {
          replyWorkspaces.push(req.workspace)
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirA,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }) }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_gn1"
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 1, messageID },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: "global",
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_global_norm",
                    sessionID: sid,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: "global",
                payload: {
                  type: "question.asked",
                  properties: {
                    id: "que_global_norm",
                    sessionID: sid,
                    questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: fixedHdr } }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `global norm ${kind}` }],
          initialRoute: { directory: dirA, workspace: "ws_stale_db" },
          initialSawScopeHeader: true,
          initialServerFixedWorkspace: fixedWs,
          initialScopeHeader: fixedHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(0)
      expect(preflightWorkspaces).not.toContain("ws_stale_db")
      expect(replyWorkspaces).toEqual([fixedWs])
    }

    // 2. hydrateTree (session.children) returning a conflicting non-fixed scope header fails closed
    {
      const sid = "ses_hydrate_conflict"
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      const client = makeMockClient(sse, fixedHdr, {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }),
        }),
      })
      client.session.children = (async () => ({
        data: [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: nonFixedHdr } }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: "hydrate conflict" }],
          initialRoute: { directory: dirA },
          initialSawScopeHeader: true,
          initialServerFixedWorkspace: fixedWs,
          initialScopeHeader: fixedHdr,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(out.stdout + out.stderr).toContain(`conflicts with established fixed workspace ${fixedWs}`)
    }
  })

  test("resolveEffectiveScope prioritizes confirmedWorkspaces over a conflicting supplied response header", () => {
    const state = {
      resolvedRouteScopes: new Map<string, string>(),
      confirmedWorkspaces: new Set<string>(["ws_confirmed_B"]),
      aliasRouteKeys: new Set<string>(),
      inFlightPermissions: new Set(),
      inFlightQuestions: new Set(),
      unconfirmedHandledPermissions: new Map(),
      unconfirmedNotFoundPermissions: new Map(),
      unconfirmedHandledQuestions: new Map(),
      unconfirmedNotFoundQuestions: new Map(),
      handledPermissions: new Map(),
      notFoundPermissionRoutes: new Set(),
      handledQuestions: new Map(),
      notFoundQuestionRoutes: new Set(),
      preflightPending: false,
      preflightRouteVersion: 0,
      sawAnyScopeHeader: false,
      sawNonFixedScopeHeader: false,
      serverFixedWorkspace: undefined,
    } as unknown as NonInteractiveState
    const route = { directory: "/tmp/d", workspace: "ws_confirmed_B" }
    const conflictingHeaders = new Headers({
      [SCOPE_HEADER]: encodeScopeHeader("/tmp/d", "ws_conflict_C", false),
    })

    expect(resolveEffectiveScope(state, route, conflictingHeaders)).toBe(JSON.stringify(["ws", "ws_confirmed_B"]))
  })

  test("executeNonInteractive seeds and reconciles serverFixedWorkspace preflight route when initialScopeHeader is omitted and persisted route carries another workspace", async () => {
    const dirA = "/tmp/ni-fixed-seed-a"
    const sid = "ses_fixed_seed"
    const fixedWs = "ws_fixed_seed_B"
    const fixedHdr = encodeScopeHeader(dirA, fixedWs, true)
    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const polledWorkspaces: Array<unknown> = []
    let permReplied = false
    let submittedAfterReply = false

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dirA, workspaceID: "ws_persisted_A" },
        error: undefined,
        // Headerless hydration response so only initialServerFixedWorkspace established fixedWs
        response: new Response("{}", { status: 200 }),
      }),
      onPermissionList: async (req) => {
        polledWorkspaces.push(req.workspace)
        return {
          data: permReplied
            ? []
            : [
                {
                  id: "per_fixed_seed",
                  sessionID: sid,
                  permission: "bash",
                  patterns: ["echo hi"],
                  metadata: {},
                  always: [],
                },
              ],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }),
        }
      },
      onQuestionList: async (req) => {
        polledWorkspaces.push(req.workspace)
        return { data: [], error: undefined, response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }) }
      },
      onPermissionReply: async () => {
        permReplied = true
        return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: fixedHdr } }) }
      },
      onPromptAsync: async (req) => {
        submittedAfterReply = permReplied
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_fs1"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: sid, sessionID: sid, active: 1, messageID },
            },
          })
          sse.push({
            directory: dirA,
            payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirA,
            payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
          })
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: fixedHdr } }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: sid,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "fixed seed preflight" }],
        initialRoute: { directory: dirA, workspace: "ws_persisted_A" },
        initialSawScopeHeader: true,
        initialServerFixedWorkspace: fixedWs,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(0)
    expect(polledWorkspaces).toContain(fixedWs)
    expect(polledWorkspaces).not.toContain("ws_persisted_A")
    expect(permReplied).toBe(true)
    expect(submittedAfterReply).toBe(true)
  })

  test("executeNonInteractive fails closed when a late scope header arrives after a confirmed post-move HTTP 200 permission or question reply was accepted headerless", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-late-hdr-a-${kind}`
      const dirB = `/tmp/ni-late-hdr-b-${kind}`
      const sid = `ses_late_hdr_${kind}`
      const wsB = "ws_late_hdr_B"
      const lateHdrB = encodeScopeHeader(dirB, wsB, false)
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let getCalls = 0
      let releasePrompt!: () => void
      const waitReplyDone = new Promise<void>((resolve) => {
        releasePrompt = resolve
      })

      const handleReply = async () => {
        queueMicrotask(releasePrompt)
        // Confirmed workspace B reply returns HTTP 200 WITHOUT a scope header while sawAnyScopeHeader is still false
        return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
      }

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          getCalls += 1
          if (getCalls === 1) {
            return {
              data: { id: sessionID, directory: dirA, workspaceID: "ws_A" },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          // Headerless GET confirms wsB
          return {
            data: { id: sessionID, directory: dirB, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        },
        onPermissionReply: handleReply,
        onQuestionReject: handleReply,
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_lh1"
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 1, messageID },
              },
            })
            sse.push({
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: sid, location: { directory: dirB, workspaceID: wsB } },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirB,
                workspace: wsB,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_late_hdr",
                    sessionID: sid,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirB,
                workspace: wsB,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: "que_late_hdr",
                    sessionID: sid,
                    questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
          })
          // Wait until the confirmed reply succeeded headerless, THEN return the first scope header on promptAsync!
          await waitReplyDone
          await new Promise((r) => setTimeout(r, 15))
          queueMicrotask(() => {
            sse.push({
              directory: dirB,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirB,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: lateHdrB } }),
          }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `late scope header ${kind}` }],
          initialRoute: { directory: dirA, workspace: "ws_A" },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(out.stdout + out.stderr).toContain("after accepting a confirmed reply without a scope header")
    }
  })

  test("executeNonInteractive fails closed when buffered move-to-B during hydration matches persisted workspace B but conflicts with fixed workspace C", async () => {
    const dirB = "/tmp/ni-hyd-same-b"
    const dirC = "/tmp/ni-hyd-same-c"
    const wsB = "ws_hyd_same_B"
    const wsC = "ws_hyd_same_C"
    const hdrFixedC = encodeScopeHeader(dirC, wsC, true)

    const sse = makeEventStream([
      { directory: "global", payload: { type: "server.connected", properties: {} } },
      {
        directory: dirB,
        workspace: wsB,
        payload: {
          type: "session.next.moved",
          properties: { sessionID: "ses_hyd_same_1", location: { directory: dirB, workspaceID: wsB } },
        },
      },
    ])
    let promptCalls = 0
    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => ({
        // Hydration already returns persisted workspace B alongside fixed workspace C
        data: { id: sessionID, directory: dirB, workspaceID: wsB },
        error: undefined,
        response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedC } }),
      }),
      onPromptAsync: async () => {
        promptCalls += 1
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedC } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: "ses_hyd_same_1",
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "buffered move same as hydration vs fixed C" }],
        initialRoute: { directory: dirB, workspace: wsB },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedC } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
    expect(promptCalls).toBe(0)
    expect(out.stdout + out.stderr).toContain(`cannot be confirmed after fixed workspace ${wsC} discovery`)
  })

  test("executeNonInteractive stops polling newly unroutable historical route in reconcilePending after permission.list discovers fixed workspace B", async () => {
    const dirA = "/tmp/ni-rec-fixed-a"
    const dirB = "/tmp/ni-rec-fixed-b"
    const wsA = "ws_rec_fixed_A"
    const wsB = "ws_rec_fixed_B"
    const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
    const sid = "ses_rec_fixed_1"

    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const questionListWorkspaces: Array<string | undefined> = []
    let promptCalls = 0

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dirA, workspaceID: wsA },
        error: undefined,
        response: new Response("{}", { status: 200 }),
      }),
      onPermissionList: async () => ({
        data: [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
      }),
      onQuestionList: async (params) => {
        questionListWorkspaces.push(typeof params.workspace === "string" ? params.workspace : undefined)
        if (params.workspace === wsA) {
          return {
            data: undefined,
            error: { message: "historical workspace A is unroutable" },
            response: new Response("unroutable", { status: 500 }),
          }
        }
        return {
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }
      },
      onPromptAsync: async (req) => {
        promptCalls += 1
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_rf1"
        queueMicrotask(() => {
          sse.push({
            directory: dirB,
            payload: {
              type: "session.tree.activity",
              properties: { rootID: sid, sessionID: sid, active: 1, messageID },
            },
          })
          sse.push({
            directory: dirB,
            payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirB,
            payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
          })
        })
        return {
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: sid,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "stop polling unroutable wsA after permission.list discovers fixed wsB" }],
        initialRoute: { directory: dirA, workspace: wsA },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(0)
    expect(promptCalls).toBe(1)
    expect(questionListWorkspaces).not.toContain(wsA)
    expect(questionListWorkspaces).toContain(wsB)
  })

  test("executeNonInteractive checks assertDeferredPreflightRequestsRoutable before dispatching preflight replies on mid-scan fixed workspace discovery", async () => {
    const dirA = "/tmp/ni-def-predisp-a"
    const wsA = "ws_def_predisp_A"
    const wsB = "ws_def_predisp_B"
    const hdrFixedB = encodeScopeHeader(dirA, wsB, true)
    const rootID = "ses_def_predisp_root"
    const childID = "ses_def_predisp_child"

    const sse = makeEventStream([
      { directory: "global", payload: { type: "server.connected", properties: {} } },
      {
        directory: dirA,
        workspace: wsA,
        payload: {
          type: "permission.asked",
          properties: {
            id: "per_deferred_wsA",
            sessionID: rootID,
            permission: "bash",
            patterns: ["echo hi"],
            metadata: {},
            always: [],
          },
        },
      },
    ])
    let replyCalls = 0
    let promptCalls = 0

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dirA, workspaceID: wsA },
        error: undefined,
        response: new Response("{}", { status: 200 }),
      }),
      onPermissionList: async (params) => {
        if (params.workspace === wsB) {
          return {
            data: [
              {
                id: "per_pending_wsB",
                sessionID: childID,
                permission: "bash",
                patterns: ["echo b"],
                metadata: {},
                always: [],
              },
            ],
            error: undefined,
            response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        }
        return {
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }
      },
      onQuestionList: async () => ({
        data: [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
      }),
      onPermissionReply: async () => {
        replyCalls += 1
        return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
      },
      onPromptAsync: async () => {
        promptCalls += 1
        return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
      },
    })
    client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
      data:
        inputArg?.sessionID === rootID
          ? [{ id: childID, parentID: rootID, directory: dirA, workspaceID: wsB }]
          : [],
      error: undefined,
      response: new Response("[]", { status: 200 }),
    })) as unknown as OpencodeClient["session"]["children"]

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: rootID,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: true,
        thinking: false,
        parts: [{ type: "text", text: "deferred preflight routability checked before reply dispatch" }],
        initialRoute: { directory: dirA, workspace: wsA },
        initialSawScopeHeader: true,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
    expect(replyCalls).toBe(0)
    expect(promptCalls).toBe(0)

    // Case 2: Untagged root route (workspace: undefined) + hydrated root wsA / child wsB + buffered local move
    // (wsA -> dirA) + deferred wsA request: discovering fixed wsB during scan invalidates the stale wsA route
    // and retries into assertDeferredPreflightRequestsRoutable() before any reply dispatch (0 replies, 0 prompts).
    {
      const sse2 = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        {
          directory: dirA,
          payload: {
            type: "session.next.moved",
            properties: { sessionID: rootID, location: { directory: dirA } },
          },
        },
        {
          directory: dirA,
          workspace: wsA,
          payload: {
            type: "permission.asked",
            properties: {
              id: "per_deferred_wsA_2",
              sessionID: rootID,
              permission: "bash",
              patterns: ["echo hi"],
              metadata: {},
              always: [],
            },
          },
        },
      ])
      let replyCalls2 = 0
      let promptCalls2 = 0
      const listWorkspaces2: Array<string | undefined> = []
      const client2 = makeMockClient(sse2, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async (params) => {
          listWorkspaces2.push(typeof params.workspace === "string" ? params.workspace : undefined)
          return {
            data:
              params.workspace === wsB
                ? [
                    {
                      id: "per_pending_wsB_2",
                      sessionID: childID,
                      permission: "bash",
                      patterns: ["echo b"],
                      metadata: {},
                      always: [],
                    },
                  ]
                : [],
            error: undefined,
            response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        },
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onPermissionReply: async () => {
          replyCalls2 += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
        onPromptAsync: async () => {
          promptCalls2 += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
      })
      client2.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
        data:
          inputArg?.sessionID === rootID
            ? [{ id: childID, parentID: rootID, directory: dirA, workspaceID: wsB }]
            : [],
        error: undefined,
        response: new Response("[]", { status: 200 }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out2 = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client: client2,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: "direct pre-dispatch deferred check" }],
          initialRoute: { directory: dirA },
          initialSawScopeHeader: true,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out2.exitCode).toBe(1)
      expect(replyCalls2).toBe(0)
      expect(promptCalls2).toBe(0)
      expect(listWorkspaces2).toContain(undefined)
    }

    // Case 3: Fixed-workspace discovery arrives on a preflight reply response itself -> fails locally (0 prompts, 0 aborts)
    {
      const sse3 = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        {
          directory: dirA,
          workspace: wsA,
          payload: {
            type: "permission.asked",
            properties: {
              id: "per_deferred_wsA_3",
              sessionID: rootID,
              permission: "bash",
              patterns: ["echo hi"],
              metadata: {},
              always: [],
            },
          },
        },
      ])
      let promptCalls3 = 0
      let abortCalls3 = 0
      const client3 = makeMockClient(sse3, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: [
            {
              id: "per_pending_reply_hdr",
              sessionID: rootID,
              permission: "bash",
              patterns: ["echo ok"],
              metadata: {},
              always: [],
            },
          ],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onPermissionReply: async () => ({
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onPromptAsync: async () => {
          promptCalls3 += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
        onAbort: async () => {
          abortCalls3 += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
      })

      const out3 = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client: client3,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: "reply-header fixed discovery fails preflight locally" }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out3.exitCode).toBe(1)
      expect(promptCalls3).toBe(0)
      expect(abortCalls3).toBe(0)
    }
  })

  test("executeNonInteractive fails closed when a headerless confirmed 404 reply (+ verify) is followed by a late x-opencode-scope header", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-late-404-a-${kind}`
      const dirB = `/tmp/ni-late-404-b-${kind}`
      const wsB = `ws_late_404_B_${kind}`
      const lateHdrB = encodeScopeHeader(dirB, wsB, false)
      const sid = `ses_late_404_${kind}`

      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let getCalls = 0
      let releasePrompt!: () => void
      const waitVerifyDone = new Promise<void>((resolve) => {
        releasePrompt = resolve
      })

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          getCalls += 1
          if (getCalls === 1) {
            return {
              data: { id: sessionID, directory: dirA, workspaceID: "ws_A" },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          return {
            data: { id: sessionID, directory: dirB, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        },
        onPermissionReply: async () => ({
          data: undefined,
          error: { message: "not found" },
          response: new Response("not found", { status: 404 }),
        }),
        onQuestionReject: async () => ({
          data: undefined,
          error: { message: "not found" },
          response: new Response("not found", { status: 404 }),
        }),
        onPermissionList: async (params) => {
          if (params.workspace === wsB) queueMicrotask(releasePrompt)
          return { data: [], error: undefined, response: new Response("[]", { status: 200 }) }
        },
        onQuestionList: async (params) => {
          if (params.workspace === wsB) queueMicrotask(releasePrompt)
          return { data: [], error: undefined, response: new Response("[]", { status: 200 }) }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_l404"
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID: sid, sessionID: sid, active: 1, messageID },
              },
            })
            sse.push({
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: sid, location: { directory: dirB, workspaceID: wsB } },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirB,
                workspace: wsB,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_late_404",
                    sessionID: sid,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirB,
                workspace: wsB,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: "que_late_404",
                    sessionID: sid,
                    questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
          })
          await waitVerifyDone
          await new Promise((r) => setTimeout(r, 15))
          queueMicrotask(() => {
            sse.push({
              directory: dirB,
              payload: { type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirB,
              payload: { type: "session.tree.activity", properties: { rootID: sid, sessionID: sid, active: 0 } },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: lateHdrB } }),
          }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: sid,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `late 404 scope header ${kind}` }],
          initialRoute: { directory: dirA, workspace: "ws_A" },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(out.stdout + out.stderr).toContain("after accepting a confirmed reply without a scope header")
    }
  })

  test("executeNonInteractive rejects stale HTTP 404 verification when another watched session confirms transport workspace mid-verification even if 404 carried a scope header", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-404-mid-a-${kind}`
      const dirB = `/tmp/ni-404-mid-b-${kind}`
      const dirC = `/tmp/ni-404-mid-c-${kind}`
      const wsB = `ws_404_mid_B_${kind}`
      const wsC = `ws_404_mid_C_${kind}`
      const hdrC = encodeScopeHeader(dirC, wsC, false)
      const hdrB = encodeScopeHeader(dirB, wsB, false)
      const rootID = `ses_404_mid_root_${kind}`
      const childID = `ses_404_mid_child_${kind}`

      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let releaseVerify!: () => void
      const waitConfirmB = new Promise<void>((resolve) => {
        releaseVerify = resolve
      })
      let childMovedConfirmed = false

      const client = makeMockClient(sse, hdrC, {
        onSessionGet: async ({ sessionID }) => {
          if (sessionID === childID) {
            childMovedConfirmed = true
            setTimeout(releaseVerify, 15)
            return {
              data: { id: childID, parentID: rootID, directory: dirB, workspaceID: wsB },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrB } }),
            }
          }
          return {
            data: { id: rootID, directory: dirA, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }),
          }
        },
        onPermissionReply: async () => {
          // Reply returns HTTP 404 WITH stale scope C header, then triggers child move confirming wsB during verification
          queueMicrotask(() => {
            sse.push({
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: childID, location: { directory: dirB, workspaceID: wsB } },
              },
            })
          })
          return {
            data: undefined,
            error: { message: "not found" },
            response: new Response("not found", { status: 404, headers: { [SCOPE_HEADER]: hdrC } }),
          }
        },
        onQuestionReject: async () => {
          queueMicrotask(() => {
            sse.push({
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: childID, location: { directory: dirB, workspaceID: wsB } },
              },
            })
          })
          return {
            data: undefined,
            error: { message: "not found" },
            response: new Response("not found", { status: 404, headers: { [SCOPE_HEADER]: hdrC } }),
          }
        },
        onPermissionList: async (params) => {
          if (params.workspace === wsB && !childMovedConfirmed) {
            // Preflight caches stale scope C for wsB; live verify waits until child confirms wsB then returns stale scope C
            if (verifyPhase) await waitConfirmB
          }
          return { data: [], error: undefined, response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }) }
        },
        onQuestionList: async (params) => {
          if (params.workspace === wsB && !childMovedConfirmed) {
            if (verifyPhase) await waitConfirmB
          }
          return { data: [], error: undefined, response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }) }
        },
        onPromptAsync: async (req) => {
          verifyPhase = true
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_404mid"
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID, sessionID: rootID, active: 1, messageID },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirA,
                workspace: wsB,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_404_mid",
                    sessionID: rootID,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirA,
                workspace: wsB,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: "que_404_mid",
                    sessionID: rootID,
                    questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
          })
          await waitConfirmB
          await new Promise((r) => setTimeout(r, 20))
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirA,
              payload: { type: "session.tree.activity", properties: { rootID, sessionID: rootID, active: 0 } },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrC } }),
          }
        },
        onAbort: async () => {
          releaseVerify()
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirA,
              payload: { type: "session.tree.activity", properties: { rootID, sessionID: rootID, active: 0 } },
            })
            sse.close()
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }) }
        },
      })
      let verifyPhase = false
      client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
        data:
          inputArg?.sessionID === rootID
            ? [{ id: childID, parentID: rootID, directory: dirA, workspaceID: "ws_child_init" }]
            : [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrC } }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `404 mid-verify confirm ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsB },
          initialSawScopeHeader: true,
          initialScopeHeader: hdrC,
          httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrC } })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(out.stdout + out.stderr).toContain("instead of explicit workspace scope")
    }
  })

  test("executeNonInteractive rejects in-flight explicit workspace-A reply when fixed workspace B is discovered mid-flight (while allowing untagged initial learning)", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-inflight-fixed-a-${kind}`
      const dirB = `/tmp/ni-inflight-fixed-b-${kind}`
      const wsA = `ws_inflight_A_${kind}`
      const wsB = `ws_inflight_B_${kind}`
      const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
      const rootID = `ses_inflight_root_${kind}`
      const childID = `ses_inflight_child_${kind}`

      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let releaseReply!: () => void
      const waitFixedDiscovered = new Promise<void>((resolve) => {
        releaseReply = resolve
      })

      const handleReply = async () => {
        // Trigger child move confirmation discovering fixed workspace B while this explicit wsA reply is in flight
        queueMicrotask(() => {
          sse.push({
            directory: dirB,
            workspace: wsB,
            payload: {
              type: "session.next.moved",
              properties: { sessionID: childID, location: { directory: dirB, workspaceID: wsB } },
            },
          })
        })
        await waitFixedDiscovered
        return {
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }
      }

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          if (sessionID === childID) {
            setTimeout(releaseReply, 15)
            return {
              data: { id: childID, parentID: rootID, directory: dirB, workspaceID: wsB },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
            }
          }
          return {
            data: { id: rootID, directory: dirA, workspaceID: wsA },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        },
        onPermissionReply: handleReply,
        onQuestionReject: handleReply,
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : "msg_if1"
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID, sessionID: rootID, active: 1, messageID },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirA,
                workspace: wsA,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: "per_explicit_wsA",
                    sessionID: rootID,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirA,
                workspace: wsA,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: "que_explicit_wsA",
                    sessionID: rootID,
                    questions: [{ question: "Confirm?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
          })
          await waitFixedDiscovered
          await new Promise((r) => setTimeout(r, 25))
          queueMicrotask(() => {
            sse.push({
              directory: dirB,
              payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirB,
              payload: { type: "session.tree.activity", properties: { rootID, sessionID: rootID, active: 0 } },
            })
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        },
      })
      client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
        data:
          inputArg?.sessionID === rootID
            ? [{ id: childID, parentID: rootID, directory: dirA, workspaceID: wsA }]
            : [],
        error: undefined,
        response: new Response("[]", { status: 200 }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `explicit wsA in-flight vs fixed B ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(out.stdout + out.stderr).toContain(`cannot be resolved by fixed workspace ${wsB}`)
    }
  })

  test("executeNonInteractive preserves historical workspace A origin when replaying buffered parent-matched session.created for already-hydrated child on fixed B", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-hyd-child-a-${kind}`
      const dirB = `/tmp/ni-hyd-child-b-${kind}`
      const wsA = `ws_hyd_child_A_${kind}`
      const wsB = `ws_hyd_child_B_${kind}`
      const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
      const rootID = `ses_hyd_child_root_${kind}`
      const childID = `ses_hyd_child_sub_${kind}`

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        {
          directory: dirA,
          workspace: wsA,
          payload: {
            type: "session.created",
            properties: {
              info: { id: childID, parentID: rootID, directory: dirA, workspaceID: wsA },
            },
          },
        },
        kind === "permission"
          ? {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_hyd_child_wsA",
                  sessionID: childID,
                  permission: "bash",
                  patterns: ["echo child"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "question.asked",
                properties: {
                  id: "que_hyd_child_wsA",
                  sessionID: childID,
                  questions: [{ question: "Child?", header: "Child", options: [] }],
                },
              },
            },
      ])

      let promptCalls = 0
      let abortCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onPromptAsync: async () => {
          promptCalls += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
        onAbort: async () => {
          abortCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
      })
      // Hydration already returns child on workspace B alongside fixed workspace B header!
      client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
        data:
          inputArg?.sessionID === rootID
            ? [{ id: childID, parentID: rootID, directory: dirB, workspaceID: wsB }]
            : [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `hydrated child historical origin ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(promptCalls).toBe(0)
      expect(abortCalls).toBe(0)
    }
  })

  test("executeNonInteractive fails closed when fixed workspace B is discovered after a live explicit workspace-A reply completed headerless", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-post-hl-a-${kind}`
      const dirB = `/tmp/ni-post-hl-b-${kind}`
      const wsA = `ws_post_hl_A_${kind}`
      const wsB = `ws_post_hl_B_${kind}`
      const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
      const rootID = `ses_post_hl_root_${kind}`

      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let reply1Done!: () => void
      const reply1Settled = new Promise<void>((r) => {
        reply1Done = r
      })
      let replyCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onPromptAsync: async ({ messageID }) => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID, sessionID: rootID, messageID: String(messageID), active: 1 },
            },
          })
          sse.push(
            kind === "permission"
              ? {
                  directory: dirA,
                  workspace: wsA,
                  payload: {
                    type: "permission.asked",
                    properties: {
                      id: "per_post_hl_1",
                      sessionID: rootID,
                      permission: "bash",
                      patterns: ["echo 1"],
                      metadata: {},
                      always: [],
                    },
                  },
                }
              : {
                  directory: dirA,
                  workspace: wsA,
                  payload: {
                    type: "question.asked",
                    properties: {
                      id: "que_post_hl_1",
                      sessionID: rootID,
                      questions: [{ question: "Q1?", header: "Q1", options: [] }],
                    },
                  },
                },
          )
          void reply1Settled.then(async () => {
            await new Promise((r) => setTimeout(r, 10))
            // Second live request triggers response carrying fixed workspace B header AFTER reply 1 completed headerless
            sse.push(
              kind === "permission"
                ? {
                    directory: dirA,
                    workspace: wsA,
                    payload: {
                      type: "permission.asked",
                      properties: {
                        id: "per_post_hl_2",
                        sessionID: rootID,
                        permission: "bash",
                        patterns: ["echo 2"],
                        metadata: {},
                        always: [],
                      },
                    },
                  }
                : {
                    directory: dirA,
                    workspace: wsA,
                    payload: {
                      type: "question.asked",
                      properties: {
                        id: "que_post_hl_2",
                        sessionID: rootID,
                        questions: [{ question: "Q2?", header: "Q2", options: [] }],
                      },
                    },
                  },
            )
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
        onPermissionReply: async () => {
          replyCalls += 1
          if (replyCalls === 1) {
            queueMicrotask(reply1Done)
            return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
          }
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        },
        onQuestionReject: async () => {
          replyCalls += 1
          if (replyCalls === 1) {
            queueMicrotask(reply1Done)
            return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
          }
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        },
        onAbort: async () => {
          sse.push({
            directory: dirA,
            payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID, sessionID: rootID, active: 0 },
            },
          })
          sse.close()
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `post-settled headerless fixed B ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(replyCalls).toBe(2)
    }
  })

  test("executeNonInteractive preserves historical workspace A origin when replaying buffered parent-matched session.created for newly discovered child absent from hydration", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-new-child-a-${kind}`
      const dirB = `/tmp/ni-new-child-b-${kind}`
      const wsA = `ws_new_child_A_${kind}`
      const wsB = `ws_new_child_B_${kind}`
      const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
      const rootID = `ses_new_child_root_${kind}`
      const childID = `ses_new_child_sub_${kind}`

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        {
          directory: dirA,
          workspace: wsA,
          payload: {
            type: "session.created",
            properties: {
              // Child absent from hydration, persisted workspaceID differs (wsB / omitted) while envelope carries wsA
              info: { id: childID, parentID: rootID, directory: dirB, workspaceID: wsB },
            },
          },
        },
        kind === "permission"
          ? {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_new_child_wsA",
                  sessionID: childID,
                  permission: "bash",
                  patterns: ["echo new child"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "question.asked",
                properties: {
                  id: "que_new_child_wsA",
                  sessionID: childID,
                  questions: [{ question: "New child?", header: "Child", options: [] }],
                },
              },
            },
      ])

      let promptCalls = 0
      let abortCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onPromptAsync: async () => {
          promptCalls += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
        onAbort: async () => {
          abortCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
      })
      // Hydration returns NO children, while carrying fixed workspace B header!
      client.session.children = (async () => ({
        data: [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: false,
          thinking: false,
          parts: [{ type: "text", text: `newly discovered child historical origin ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(out.exitCode).toBe(1)
      expect(promptCalls).toBe(0)
      expect(abortCalls).toBe(0)
    }
  })

  test("matchesWatchedDisposal ignores live foreign global.disposed matching stale persisted route on fixed workspace server", () => {
    const state = {
      watchedSessions: new Set(["ses_fixed_disp"]),
      sessionRoutes: new Map([["ses_fixed_disp", { directory: "/tmp/stale-a", workspace: "ws_stale_A" }]]),
      trustedWorkspacesBySession: new Map([["ses_fixed_disp", new Set(["ws_stale_A"])]]),
      serverFixedWorkspace: "ws_fixed_B",
    } as unknown as NonInteractiveState

    const foreignGlobalDisposed: GlobalEvent = {
      directory: "global",
      workspace: "ws_stale_A",
      payload: { id: "evt_disp_1", type: "global.disposed", properties: {} },
    }
    const fixedGlobalDisposed: GlobalEvent = {
      directory: "global",
      workspace: "ws_fixed_B",
      payload: { id: "evt_disp_2", type: "global.disposed", properties: {} },
    }
    const untaggedGlobalDisposed: GlobalEvent = {
      directory: "global",
      payload: { id: "evt_disp_3", type: "global.disposed", properties: {} },
    }

    expect(matchesWatchedDisposal(state, foreignGlobalDisposed, false)).toBe(false)
    expect(matchesWatchedDisposal(state, foreignGlobalDisposed, true)).toBe(true)
    expect(matchesWatchedDisposal(state, fixedGlobalDisposed, false)).toBe(true)
    expect(matchesWatchedDisposal(state, untaggedGlobalDisposed, false)).toBe(true)
  })

  test("executeNonInteractive retains deferred preflight explicit workspace A provenance and fails closed if promptAsync first discovers fixed workspace B", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-preflight-prov-a-${kind}`
      const dirB = `/tmp/ni-preflight-prov-b-${kind}`
      const wsA = `ws_preflight_prov_A_${kind}`
      const wsB = `ws_preflight_prov_B_${kind}`
      const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
      const rootID = `ses_preflight_prov_root_${kind}`

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        kind === "permission"
          ? {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_preflight_prov",
                  sessionID: rootID,
                  permission: "bash",
                  patterns: ["echo p"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "question.asked",
                properties: {
                  id: "que_preflight_prov",
                  sessionID: rootID,
                  questions: [{ question: "P?", header: "P", options: [] }],
                },
              },
            },
      ])

      let replied = false
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data:
            kind === "permission" && !replied
              ? [
                  {
                    id: "per_preflight_prov",
                    sessionID: rootID,
                    permission: "bash",
                    patterns: ["echo p"],
                    metadata: {},
                    always: [],
                  },
                ]
              : [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onQuestionList: async () => ({
          data:
            kind === "question" && !replied
              ? [
                  {
                    id: "que_preflight_prov",
                    sessionID: rootID,
                    questions: [{ question: "P?", header: "P", options: [] }],
                  },
                ]
              : [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onPermissionReply: async () => {
          replied = true
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onQuestionReject: async () => {
          replied = true
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPromptAsync: async ({ messageID }) => {
          sse.push({
            directory: dirB,
            payload: {
              type: "session.tree.activity",
              properties: { rootID, sessionID: rootID, messageID: String(messageID), active: 1 },
            },
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        },
        onAbort: async () => {
          sse.push({
            directory: dirB,
            payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirB,
            payload: {
              type: "session.tree.activity",
              properties: { rootID, sessionID: rootID, active: 0 },
            },
          })
          sse.close()
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `deferred preflight explicit ws provenance ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(replied).toBe(true)
      expect(out.exitCode).toBe(1)
    }
  })

  test("executeNonInteractive rejects live HTTP 200 permission and question replies missing or malformed scope headers on uncached routes of header-emitting servers", async () => {
    for (const kind of ["permission", "question"] as const) {
      for (const badMode of ["missing", "malformed"] as const) {
        const dirA = `/tmp/ni-uncached-a-${kind}-${badMode}`
        const dirOther = `/tmp/ni-uncached-other-${kind}-${badMode}`
        const hdrDirA = encodeScopeHeader(dirA, undefined, false)
        const rootID = `ses_uncached_root_${kind}_${badMode}`
        const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])

        const client = makeMockClient(sse, hdrDirA, {
          onSessionGet: async ({ sessionID }) => ({
            data: { id: sessionID, directory: dirA },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrDirA } }),
          }),
          onPermissionList: async () => ({
            data: [],
            error: undefined,
            response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrDirA } }),
          }),
          onQuestionList: async () => ({
            data: [],
            error: undefined,
            response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrDirA } }),
          }),
          onPromptAsync: async ({ messageID }) => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID, sessionID: rootID, messageID: String(messageID), active: 1 },
              },
            })
            // Emit live request targeting uncached directory dirOther (not in resolvedRouteScopes)
            sse.push(
              kind === "permission"
                ? {
                    directory: dirOther,
                    payload: {
                      type: "permission.asked",
                      properties: {
                        id: "per_uncached_bad",
                        sessionID: rootID,
                        permission: "bash",
                        patterns: ["echo u"],
                        metadata: {},
                        always: [],
                      },
                    },
                  }
                : {
                    directory: dirOther,
                    payload: {
                      type: "question.asked",
                      properties: {
                        id: "que_uncached_bad",
                        sessionID: rootID,
                        questions: [{ question: "U?", header: "U", options: [] }],
                      },
                    },
                  },
            )
            return {
              data: undefined,
              error: undefined,
              response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrDirA } }),
            }
          },
          onPermissionReply: async () => ({
            data: true,
            error: undefined,
            response:
              badMode === "missing"
                ? new Response("true", { status: 200 })
                : new Response("true", { status: 200, headers: { [SCOPE_HEADER]: "not-json" } }),
          }),
          onQuestionReject: async () => ({
            data: true,
            error: undefined,
            response:
              badMode === "missing"
                ? new Response("true", { status: 200 })
                : new Response("true", { status: 200, headers: { [SCOPE_HEADER]: "not-json" } }),
          }),
          onAbort: async () => {
            sse.push({
              directory: dirA,
              payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID, sessionID: rootID, active: 0 },
              },
            })
            sse.close()
            return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrDirA } }) }
          },
        })

        const out = await runWithCapturedOutput(() =>
          executeNonInteractive({
            client,
            sessionID: rootID,
            format: "json",
            attach: false,
            autoShare: false,
            share: false,
            auto: true,
            thinking: false,
            parts: [{ type: "text", text: `uncached live bad header ${kind} ${badMode}` }],
            initialRoute: { directory: dirA },
            initialSawScopeHeader: true,
            httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrDirA } })),
            sseFetch: asFetch(async () => new Response("", { status: 200, headers: { [SCOPE_HEADER]: hdrDirA } })),
          }),
        )

        expect(out.exitCode).toBe(1)
      }
    }
  })

  test("executeNonInteractive retains headerless preflight 404 explicit workspace A provenance and fails closed if promptAsync first discovers fixed workspace B", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-preflight-404-a-${kind}`
      const dirB = `/tmp/ni-preflight-404-b-${kind}`
      const wsA = `ws_preflight_404_A_${kind}`
      const wsB = `ws_preflight_404_B_${kind}`
      const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
      const rootID = `ses_preflight_404_root_${kind}`

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        kind === "permission"
          ? {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_preflight_404",
                  sessionID: rootID,
                  permission: "bash",
                  patterns: ["echo 404"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "question.asked",
                properties: {
                  id: "que_preflight_404",
                  sessionID: rootID,
                  questions: [{ question: "404?", header: "404", options: [] }],
                },
              },
            },
      ])

      let got404 = false
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data:
            kind === "permission" && !got404
              ? [
                  {
                    id: "per_preflight_404",
                    sessionID: rootID,
                    permission: "bash",
                    patterns: ["echo 404"],
                    metadata: {},
                    always: [],
                  },
                ]
              : [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onQuestionList: async () => ({
          data:
            kind === "question" && !got404
              ? [
                  {
                    id: "que_preflight_404",
                    sessionID: rootID,
                    questions: [{ question: "404?", header: "404", options: [] }],
                  },
                ]
              : [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onPermissionReply: async () => {
          got404 = true
          return { data: undefined, error: { name: "NotFoundError" }, response: new Response("{}", { status: 404 }) }
        },
        onQuestionReject: async () => {
          got404 = true
          return { data: undefined, error: { name: "NotFoundError" }, response: new Response("{}", { status: 404 }) }
        },
        onPromptAsync: async ({ messageID }) => {
          sse.push({
            directory: dirB,
            payload: {
              type: "session.tree.activity",
              properties: { rootID, sessionID: rootID, messageID: String(messageID), active: 1 },
            },
          })
          return {
            data: undefined,
            error: undefined,
            response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        },
        onAbort: async () => {
          sse.push({
            directory: dirB,
            payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
          })
          sse.push({
            directory: dirB,
            payload: {
              type: "session.tree.activity",
              properties: { rootID, sessionID: rootID, active: 0 },
            },
          })
          sse.close()
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `headerless preflight 404 provenance ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )

      expect(got404).toBe(true)
      expect(out.exitCode).toBe(1)
    }
  })

  test("executeNonInteractive rejects buffered same-workspace move B when permission.list later discovers fixed workspace C", async () => {
    const dirB = "/tmp/ni-same-move-b"
    const dirC = "/tmp/ni-same-move-c"
    const wsB = "ws_same_move_B"
    const wsC = "ws_same_move_C"
    const hdrFixedC = encodeScopeHeader(dirC, wsC, true)
    const rootID = "ses_same_move_root"

    const sse = makeEventStream([
      { directory: "global", payload: { type: "server.connected", properties: {} } },
      {
        directory: dirB,
        workspace: wsB,
        payload: {
          type: "session.next.moved",
          properties: { sessionID: rootID, location: { directory: dirB, workspaceID: wsB } },
        },
      },
    ])

    let promptCalls = 0
    let abortCalls = 0
    const client = makeMockClient(sse, "", {
      // Headerless hydration already reports wsB, so buffered move-to-B hits sameWorkspace branch
      onSessionGet: async ({ sessionID }) => ({
        data: { id: sessionID, directory: dirB, workspaceID: wsB },
        error: undefined,
        response: new Response("{}", { status: 200 }),
      }),
      // First fixed-C header arrives later during reconcilePending permission.list
      onPermissionList: async () => ({
        data: [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedC } }),
      }),
      onQuestionList: async () => ({
        data: [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedC } }),
      }),
      onPromptAsync: async () => {
        promptCalls += 1
        return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedC } }) }
      },
      onAbort: async () => {
        abortCalls += 1
        return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedC } }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: rootID,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: false,
        thinking: false,
        parts: [{ type: "text", text: "buffered same-workspace move B vs later fixed C" }],
        initialRoute: { directory: dirB, workspace: wsB },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )

    expect(out.exitCode).toBe(1)
    expect(promptCalls).toBe(0)
    expect(abortCalls).toBe(0)
  })

  test("executeNonInteractive preserves explicitWorkspace on deduplicated live permission/question events across preflight 200 and 404", async () => {
    for (const kind of ["permission", "question"] as const) {
      for (const replyStatus of [200, 404] as const) {
        const dirA = `/tmp/ni-dedup-ws-a-${kind}-${replyStatus}`
        const dirB = `/tmp/ni-dedup-ws-b-${kind}-${replyStatus}`
        const wsA = `ws_dedup_A_${kind}_${replyStatus}`
        const wsB = `ws_dedup_B_${kind}_${replyStatus}`
        const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
        const rootID = `ses_dedup_root_${kind}_${replyStatus}`
        const reqID = `${kind}_dedup_${replyStatus}`

        const sse = makeEventStream([
          { directory: "global", payload: { type: "server.connected", properties: {} } },
        ])

        let listCount = 0
        let promptCalled!: () => void
        const promptGate = new Promise<void>((r) => {
          promptCalled = r
        })
        let releasePrompt!: () => void
        const promptRelease = new Promise<void>((r) => {
          releasePrompt = r
        })

        const client = makeMockClient(sse, "", {
          onSessionGet: async ({ sessionID }) => ({
            data: { id: sessionID, directory: dirA, workspaceID: wsA },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }),
          onPermissionList: async () => {
            if (kind !== "permission") return { data: [], error: undefined, response: new Response("[]", { status: 200 }) }
            listCount += 1
            if (listCount === 1) {
              return {
                data: [{ id: reqID, sessionID: rootID, permission: "bash", patterns: ["echo hi"], metadata: {}, always: [] }],
                error: undefined,
                response: new Response("[]", { status: 200 }),
              }
            }
            return { data: [], error: undefined, response: new Response("[]", { status: 200 }) }
          },
          onQuestionList: async () => {
            if (kind !== "question") return { data: [], error: undefined, response: new Response("[]", { status: 200 }) }
            listCount += 1
            if (listCount === 1) {
              return {
                data: [{ id: reqID, sessionID: rootID, questions: [] }],
                error: undefined,
                response: new Response("[]", { status: 200 }),
              }
            }
            return { data: [], error: undefined, response: new Response("[]", { status: 200 }) }
          },
          onPermissionReply: async () =>
            replyStatus === 200
              ? { data: true, error: undefined, response: new Response("true", { status: 200 }) }
              : { data: undefined, error: { name: "NotFoundError" }, response: new Response("{}", { status: 404 }) },
          onQuestionReject: async () =>
            replyStatus === 200
              ? { data: true, error: undefined, response: new Response("true", { status: 200 }) }
              : { data: undefined, error: { name: "NotFoundError" }, response: new Response("{}", { status: 404 }) },
          onPromptAsync: async () => {
            promptCalled()
            await promptRelease
            return {
              data: undefined,
              error: undefined,
              response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }),
            }
          },
        })

        const runPromise = runWithCapturedOutput(() =>
          executeNonInteractive({
            client,
            sessionID: rootID,
            format: "json",
            attach: false,
            autoShare: false,
            share: false,
            auto: true,
            thinking: false,
            parts: [{ type: "text", text: `dedup explicit ws ${kind} ${replyStatus}` }],
            initialRoute: { directory: dirA, workspace: wsA },
            initialSawScopeHeader: false,
            httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
            sseFetch: asFetch(async () => new Response("", { status: 200 })),
          }),
        )

        await promptGate
        // Emit delayed live SSE event explicitly tagged wsA — hits dedup early-return!
        if (kind === "permission") {
          sse.push({
            directory: dirA,
            workspace: wsA,
            payload: {
              type: "permission.asked",
              properties: { id: reqID, sessionID: rootID, permission: "bash", patterns: ["echo hi"], metadata: {}, always: [] },
            },
          })
        }
        if (kind === "question") {
          sse.push({
            directory: dirA,
            workspace: wsA,
            payload: {
              type: "question.asked",
              properties: { id: reqID, sessionID: rootID, questions: [] },
            },
          })
        }
        await new Promise((r) => setTimeout(r, 20))
        // Now release prompt response carrying first scope header declaring fixed workspace B
        releasePrompt()

        const out = await runPromise
        sse.close()
        expect(out.exitCode).toBe(1)
      }
    }
  })

  test("executeNonInteractive fails fixed-workspace discovery immediately on in-flight explicit wsA reply without auto-approving queued wsB permission", async () => {
    const dirA = "/tmp/ni-inflight-block-b-a"
    const dirB = "/tmp/ni-inflight-block-b-b"
    const wsA = "ws_inflight_block_A"
    const wsB = "ws_inflight_block_B"
    const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
    const rootID = "ses_inflight_block_root"
    const childID = "ses_inflight_block_child"

    const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
    const repliedIDs: string[] = []
    let releaseReplyA!: () => void
    const waitReplyA = new Promise<void>((r) => {
      releaseReplyA = r
    })

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }) => {
        if (sessionID === childID) {
          return {
            data: { id: childID, parentID: rootID, directory: dirB, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
          }
        }
        return {
          data: { id: rootID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }
      },
      onPermissionReply: async (inputArg) => {
        const reqID = String(inputArg.requestID)
        repliedIDs.push(reqID)
        if (reqID === "per_live_wsA") {
          // While wsA reply is still pending, push child move to wsB followed immediately by a wsB permission
          queueMicrotask(() => {
            sse.push({
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: childID, location: { directory: dirB, workspaceID: wsB } },
              },
            })
            sse.push({
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_queued_wsB",
                  sessionID: childID,
                  permission: "bash",
                  patterns: ["rm -rf /tmp/should-not-approve"],
                  metadata: {},
                  always: [],
                },
              },
            })
          })
          await waitReplyA
        }
        return {
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }
      },
      onPromptAsync: async (req) => {
        const messageID = typeof req.messageID === "string" ? req.messageID : "msg_ib1"
        queueMicrotask(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID, sessionID: rootID, active: 1, messageID },
            },
          })
          sse.push({
            directory: dirA,
            workspace: wsA,
            payload: {
              type: "permission.asked",
              properties: {
                id: "per_live_wsA",
                sessionID: rootID,
                permission: "bash",
                patterns: ["echo hi"],
                metadata: {},
                always: [],
              },
            },
          })
        })
        return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
      },
    })
    client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
      data:
        inputArg?.sessionID === rootID
          ? [{ id: childID, parentID: rootID, directory: dirA, workspaceID: wsA }]
          : [],
      error: undefined,
      response: new Response("[]", { status: 200 }),
    })) as unknown as OpencodeClient["session"]["children"]

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: rootID,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: true,
        thinking: false,
        parts: [{ type: "text", text: "in-flight wsA blocks queued wsB auto-approval" }],
        initialRoute: { directory: dirA, workspace: wsA },
        initialSawScopeHeader: false,
        httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )
    releaseReplyA()
    sse.close()

    expect(out.exitCode).toBe(1)
    expect(out.stdout + out.stderr).toContain(`cannot be resolved by fixed workspace ${wsB}`)
    expect(repliedIDs).toEqual(["per_live_wsA"])
  })

  test("executeNonInteractive preserves historical info.workspaceID from parent-matched untagged session.created for already-hydrated child on fixed B", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-hyd-untagged-a-${kind}`
      const dirB = `/tmp/ni-hyd-untagged-b-${kind}`
      const wsA = `ws_hyd_untagged_A_${kind}`
      const wsB = `ws_hyd_untagged_B_${kind}`
      const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
      const rootID = `ses_hyd_untagged_root_${kind}`
      const childID = `ses_hyd_untagged_sub_${kind}`

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        // Parent-matched UNTAGGED session.created (no envelope.workspace) with historical info.workspaceID = wsA
        {
          directory: dirA,
          payload: {
            type: "session.created",
            properties: {
              info: { id: childID, parentID: rootID, directory: dirA, workspaceID: wsA },
            },
          },
        },
        kind === "permission"
          ? {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_hyd_untagged_wsA",
                  sessionID: childID,
                  permission: "bash",
                  patterns: ["echo untagged-child"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "question.asked",
                properties: {
                  id: "que_hyd_untagged_wsA",
                  sessionID: childID,
                  questions: [{ question: "Untagged child?", header: "Child", options: [] }],
                },
              },
            },
      ])

      let promptCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirB, workspaceID: wsB },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onPermissionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
        }),
        onPromptAsync: async () => {
          promptCalls += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204, headers: { [SCOPE_HEADER]: hdrFixedB } }) }
        },
      })
      client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
        data:
          inputArg?.sessionID === rootID
            ? [{ id: childID, parentID: rootID, directory: dirB, workspaceID: wsB }]
            : [],
        error: undefined,
        response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `untagged session.created hist wsA ${kind}` }],
          initialRoute: { directory: dirB, workspace: wsB },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(out.exitCode).toBe(1)
      expect(promptCalls).toBe(0)
      expect(out.stdout + out.stderr).toContain(`cannot be routed on fixed-workspace server ${wsB}`)
    }
  })

  test("executeNonInteractive rejects conflicting fixed workspace during preflight move confirmation immediately when a deferred preflight request targeted wsA", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-preflight-deferred-move-a-${kind}`
      const dirB = `/tmp/ni-preflight-deferred-move-b-${kind}`
      const wsA = `ws_preflight_def_A_${kind}`
      const wsB = `ws_preflight_def_B_${kind}`
      const hdrFixedB = encodeScopeHeader(dirB, wsB, true)
      const rootID = `ses_preflight_def_root_${kind}`
      const child1ID = `ses_preflight_def_c1_${kind}`
      const child2ID = `ses_preflight_def_c2_${kind}`

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        kind === "permission"
          ? {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_preflight_def_wsA",
                  sessionID: rootID,
                  permission: "bash",
                  patterns: ["echo hi"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "question.asked",
                properties: {
                  id: "que_preflight_def_wsA",
                  sessionID: rootID,
                  questions: [{ question: "Proceed?", header: "Confirm", options: [] }],
                },
              },
            },
        {
          directory: dirB,
          workspace: wsB,
          payload: {
            type: "session.next.moved",
            properties: { sessionID: child1ID, location: { directory: dirB, workspaceID: wsB } },
          },
        },
        {
          directory: dirB,
          workspace: wsB,
          payload: {
            type: "session.next.moved",
            properties: { sessionID: child2ID, location: { directory: dirB, workspaceID: wsB } },
          },
        },
      ])

      let child2GetCalls = 0
      let replyCalls = 0
      let promptCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          if (sessionID === child1ID) {
            return {
              data: { id: child1ID, parentID: rootID, directory: dirB, workspaceID: wsB },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
            }
          }
          if (sessionID === child2ID) {
            child2GetCalls += 1
            return {
              data: { id: child2ID, parentID: rootID, directory: dirB, workspaceID: wsB },
              error: undefined,
              response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrFixedB } }),
            }
          }
          return {
            data: { id: sessionID, directory: dirA, workspaceID: wsA },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        },
        onPermissionReply: async () => {
          replyCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onQuestionReject: async () => {
          replyCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPromptAsync: async () => {
          promptCalls += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })
      client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
        data:
          inputArg?.sessionID === rootID
            ? [
                { id: child1ID, parentID: rootID, directory: dirA, workspaceID: wsA },
                { id: child2ID, parentID: rootID, directory: dirA, workspaceID: wsA },
              ]
            : [],
        error: undefined,
        response: new Response("[]", { status: 200 }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `preflight deferred wsA blocks second move GET ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(out.exitCode).toBe(1)
      expect(child2GetCalls).toBe(0)
      expect(replyCalls).toBe(0)
      expect(promptCalls).toBe(0)
    }
  })

  test("executeNonInteractive rejects live HTTP 200 permission and question replies returning a conflicting non-fixed workspace scope on an unconfirmed route", async () => {
    for (const kind of ["permission", "question"] as const) {
      const rootID = `ses_root_live200_mismatch_${kind}`
      const childID = `ses_child_live200_mismatch_${kind}`
      const dirRoot = `/tmp/live200-mismatch-root-${kind}`
      const dirChild = `/tmp/live200-mismatch-child-${kind}`
      const wsA = `wrk_live200_a_${kind}`
      const wsB = `wrk_live200_b_${kind}`
      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
      ])
      let replyCalls = 0
      const scopeBHeader = encodeScopeHeader(dirChild, wsB, false)

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirRoot },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : `msg_live200_${kind}`
          queueMicrotask(() => {
            sse.push({
              directory: dirRoot,
              payload: { type: "session.tree.activity", properties: { rootID, sessionID: rootID, active: 1, messageID } },
            })
            sse.push({
              directory: dirRoot,
              payload: {
                type: "session.created",
                properties: { info: { id: childID, parentID: rootID, directory: dirChild, workspaceID: wsA } },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirChild,
                workspace: wsA,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: `perm_live200_${kind}`,
                    sessionID: childID,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirChild,
                workspace: wsA,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: `ques_live200_${kind}`,
                    sessionID: childID,
                    questions: [{ question: "Continue?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
        onAbort: async () => {
          queueMicrotask(() => {
            sse.push({
              directory: dirRoot,
              payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirRoot,
              payload: { type: "session.tree.activity", properties: { rootID, sessionID: rootID, active: 0 } },
            })
            sse.close()
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPermissionReply: async () => {
          replyCalls += 1
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
          }
        },
        onQuestionReject: async () => {
          replyCalls += 1
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
          }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `live 200 wrong ws ${kind}` }],
          initialRoute: { directory: dirRoot },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(replyCalls).toBe(1)
      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain("instead of explicit workspace scope")
    }
  })

  test("executeNonInteractive rejects live HTTP 404 and verification replies returning a cached non-fixed conflicting workspace scope", async () => {
    for (const kind of ["permission", "question"] as const) {
      const rootID = `ses_root_live404_mismatch_${kind}`
      const dirRoot = `/tmp/live404-mismatch-root-${kind}`
      const dirB = `/tmp/live404-mismatch-b-${kind}`
      const wsA = `wrk_live404_a_${kind}`
      const wsB = `wrk_live404_b_${kind}`
      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
      ])
      const scopeBHeader = encodeScopeHeader(dirB, wsB, false)
      let replyCalls = 0

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirRoot, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : `msg_live404_${kind}`
          queueMicrotask(() => {
            sse.push({
              directory: dirRoot,
              payload: { type: "session.tree.activity", properties: { rootID, sessionID: rootID, active: 1, messageID } },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirRoot,
                workspace: wsA,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: `perm_live404_${kind}`,
                    sessionID: rootID,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirRoot,
                workspace: wsA,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: `ques_live404_${kind}`,
                    sessionID: rootID,
                    questions: [{ question: "Continue?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
        onPermissionReply: async () => {
          replyCalls += 1
          return {
            data: undefined,
            error: { name: "NotFoundError" },
            response: new Response("{}", { status: 404, headers: { [SCOPE_HEADER]: scopeBHeader } }),
          }
        },
        onQuestionReject: async () => {
          replyCalls += 1
          return {
            data: undefined,
            error: { name: "NotFoundError" },
            response: new Response("{}", { status: 404, headers: { [SCOPE_HEADER]: scopeBHeader } }),
          }
        },
        onAbort: async () => {
          queueMicrotask(() => {
            sse.push({
              directory: dirRoot,
              payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirRoot,
              payload: { type: "session.tree.activity", properties: { rootID, sessionID: rootID, active: 0 } },
            })
            sse.close()
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `live 404 wrong ws ${kind}` }],
          initialRoute: { directory: dirRoot, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(replyCalls).toBe(1)
      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain("instead of explicit workspace scope")
    }
  })

  test("executeNonInteractive rejects preflight dispatch when deferred SSE explicit workspace B conflicts with transport route workspace A on non-fixed server", async () => {
    for (const kind of ["permission", "question"] as const) {
      const rootID = `ses_root_preflight_mask_${kind}`
      const childID = `ses_child_preflight_mask_${kind}`
      const dirA = `/tmp/preflight-mask-a-${kind}`
      const dirB = `/tmp/preflight-mask-b-${kind}`
      const wsA = `wrk_preflight_mask_a_${kind}`
      const wsB = `wrk_preflight_mask_b_${kind}`
      const scopeAHeader = encodeScopeHeader(dirA, wsA, false)
      const scopeBHeader = encodeScopeHeader(dirB, wsB, false)
      const reqID = `${kind === "permission" ? "perm" : "ques"}_preflight_mask_${kind}`

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        kind === "permission"
          ? {
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "permission.asked",
                properties: {
                  id: reqID,
                  sessionID: childID,
                  permission: "bash",
                  patterns: ["echo hi"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirB,
              workspace: wsB,
              payload: {
                type: "question.asked",
                properties: {
                  id: reqID,
                  sessionID: childID,
                  questions: [{ question: "Proceed?", header: "Confirm", options: [] }],
                },
              },
            },
      ])

      let replyCalls = 0
      let promptCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async (params) => ({
          data:
            kind === "permission" && params.workspace === wsA
              ? [
                  {
                    id: reqID,
                    sessionID: childID,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                ]
              : [],
          error: undefined,
          response: new Response("[]", {
            status: 200,
            headers: { [SCOPE_HEADER]: params.workspace === wsA ? scopeAHeader : scopeBHeader },
          }),
        }),
        onQuestionList: async (params) => ({
          data:
            kind === "question" && params.workspace === wsA
              ? [
                  {
                    id: reqID,
                    sessionID: childID,
                    questions: [{ question: "Proceed?", header: "Confirm", options: [] }],
                  },
                ]
              : [],
          error: undefined,
          response: new Response("[]", {
            status: 200,
            headers: { [SCOPE_HEADER]: params.workspace === wsA ? scopeAHeader : scopeBHeader },
          }),
        }),
        onPermissionReply: async () => {
          replyCalls += 1
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
          }
        },
        onQuestionReject: async () => {
          replyCalls += 1
          return {
            data: true,
            error: undefined,
            response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
          }
        },
        onPromptAsync: async () => {
          promptCalls += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })
      client.session.children = (async (inputArg?: { readonly sessionID?: string }) => ({
        data:
          inputArg?.sessionID === rootID
            ? [{ id: childID, parentID: rootID, directory: dirB, workspaceID: wsB }]
            : [],
        error: undefined,
        response: new Response("[]", { status: 200 }),
      })) as unknown as OpencodeClient["session"]["children"]

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `preflight mask ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(replyCalls).toBe(0)
      expect(promptCalls).toBe(0)
      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain(`with explicit workspace ${wsB} conflicts with route`)
    }
  })

  test("executeNonInteractive rejects conflicting multiple deferred explicit workspaces for the same request ID before preflight dispatch", async () => {
    for (const kind of ["permission", "question"] as const) {
      const rootID = `ses_root_dup_deferred_${kind}`
      const dirA = `/tmp/dup-deferred-a-${kind}`
      const dirB = `/tmp/dup-deferred-b-${kind}`
      const wsA = `wrk_dup_def_a_${kind}`
      const wsB = `wrk_dup_def_b_${kind}`
      const scopeAHeader = encodeScopeHeader(dirA, wsA, false)
      const scopeBHeader = encodeScopeHeader(dirB, wsB, false)
      const reqID = `${kind === "permission" ? "perm" : "ques"}_dup_def_${kind}`

      const makeReqFrame = (dir: string, ws: string) =>
        kind === "permission"
          ? {
              directory: dir,
              workspace: ws,
              payload: {
                type: "permission.asked",
                properties: {
                  id: reqID,
                  sessionID: rootID,
                  permission: "bash",
                  patterns: ["echo hi"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dir,
              workspace: ws,
              payload: {
                type: "question.asked",
                properties: {
                  id: reqID,
                  sessionID: rootID,
                  questions: [{ question: "Proceed?", header: "Confirm", options: [] }],
                },
              },
            }

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        makeReqFrame(dirA, wsA),
        {
          directory: dirB,
          workspace: wsB,
          payload: {
            type: "session.next.moved",
            properties: { sessionID: rootID, location: { directory: dirB, workspaceID: wsB } },
          },
        },
        makeReqFrame(dirB, wsB),
      ])

      let replyCalls = 0
      let promptCalls = 0
      let getCalls = 0
      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => {
          getCalls += 1
          if (getCalls === 1) {
            return {
              data: { id: sessionID, directory: dirA, workspaceID: wsA },
              error: undefined,
              response: new Response("{}", { status: 200 }),
            }
          }
          return {
            data: { id: sessionID, directory: dirB, workspaceID: wsB },
            error: undefined,
            response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
          }
        },
        onPermissionList: async (params) => ({
          data:
            kind === "permission" && params.workspace === wsA
              ? [{ id: reqID, sessionID: rootID, permission: "bash", patterns: ["echo hi"], metadata: {}, always: [] }]
              : [],
          error: undefined,
          response: new Response("[]", {
            status: 200,
            headers: { [SCOPE_HEADER]: params.workspace === wsA ? scopeAHeader : scopeBHeader },
          }),
        }),
        onQuestionList: async (params) => ({
          data:
            kind === "question" && params.workspace === wsA
              ? [{ id: reqID, sessionID: rootID, questions: [{ question: "Proceed?", header: "Confirm", options: [] }] }]
              : [],
          error: undefined,
          response: new Response("[]", {
            status: 200,
            headers: { [SCOPE_HEADER]: params.workspace === wsA ? scopeAHeader : scopeBHeader },
          }),
        }),
        onPermissionReply: async () => {
          replyCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onQuestionReject: async () => {
          replyCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPromptAsync: async () => {
          promptCalls += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `dup deferred ws ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(replyCalls).toBe(0)
      expect(promptCalls).toBe(0)
      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain("received conflicting deferred explicit workspaces")
    }
  })

  test("executeNonInteractive rejects known non-fixed scope mismatch before mutating preflight or live reply dispatch", async () => {
    for (const kind of ["permission", "question"] as const) {
      // Part 1: Preflight pending item on unconfirmed wsA resolving to non-fixed wsB fails BEFORE mutating dispatch
      const rootID1 = `ses_root_known_nf_pre_${kind}`
      const dirA = `/tmp/known-nf-a-${kind}`
      const dirB = `/tmp/known-nf-b-${kind}`
      const wsA = `wrk_known_nf_a_${kind}`
      const wsB = `wrk_known_nf_b_${kind}`
      const scopeBHeader = encodeScopeHeader(dirB, wsB, false)
      const reqID1 = `${kind === "permission" ? "perm" : "ques"}_known_nf_pre_${kind}`

      const sse1 = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let replyCalls1 = 0
      let promptCalls1 = 0
      const client1 = makeMockClient(sse1, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async (params) => ({
          data:
            kind === "permission" && params.workspace === wsA
              ? [{ id: reqID1, sessionID: rootID1, permission: "bash", patterns: ["echo hi"], metadata: {}, always: [] }]
              : [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
        }),
        onQuestionList: async (params) => ({
          data:
            kind === "question" && params.workspace === wsA
              ? [{ id: reqID1, sessionID: rootID1, questions: [{ question: "Proceed?", header: "Confirm", options: [] }] }]
              : [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
        }),
        onPermissionReply: async () => {
          replyCalls1 += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }) }
        },
        onQuestionReject: async () => {
          replyCalls1 += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }) }
        },
        onPromptAsync: async () => {
          promptCalls1 += 1
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })
      const out1 = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client: client1,
          sessionID: rootID1,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `known non-fixed preflight ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse1.close()
      expect(replyCalls1).toBe(0)
      expect(promptCalls1).toBe(0)
      expect(out1.exitCode).toBe(1)

      // Part 2: Live request targeting wsA after preflight cached non-fixed wsA -> wsB rejects BEFORE mutating dispatch
      const rootID2 = `ses_root_known_nf_live_${kind}`
      const sse2 = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let replyCalls2 = 0
      const client2 = makeMockClient(sse2, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }),
        }),
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : `msg_known_nf_${kind}`
          queueMicrotask(() => {
            sse2.push({
              directory: dirA,
              payload: { type: "session.tree.activity", properties: { rootID: rootID2, sessionID: rootID2, active: 1, messageID } },
            })
            if (kind === "permission") {
              sse2.push({
                directory: dirA,
                workspace: wsA,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: `perm_known_nf_live_${kind}`,
                    sessionID: rootID2,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse2.push({
                directory: dirA,
                workspace: wsA,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: `ques_known_nf_live_${kind}`,
                    sessionID: rootID2,
                    questions: [{ question: "Proceed?", header: "Confirm", options: [] }],
                  },
                },
              })
            }
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
        onPermissionReply: async () => {
          replyCalls2 += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }) }
        },
        onQuestionReject: async () => {
          replyCalls2 += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: scopeBHeader } }) }
        },
        onAbort: async () => {
          queueMicrotask(() => {
            sse2.push({
              directory: dirA,
              payload: { type: "session.status", properties: { sessionID: rootID2, status: { type: "idle" } } },
            })
            sse2.push({
              directory: dirA,
              payload: { type: "session.tree.activity", properties: { rootID: rootID2, sessionID: rootID2, active: 0 } },
            })
            sse2.close()
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
      })
      const out2 = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client: client2,
          sessionID: rootID2,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `known non-fixed live ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse2.close()
      expect(replyCalls2).toBe(0)
      expect(out2.exitCode).toBe(1)
      expect(`${out2.stdout}\n${out2.stderr}`).toContain("instead of explicit workspace scope")
    }
  })

  test("executeNonInteractive rejects headerless preflight directory-only route when deferred SSE carries explicit workspace", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-headerless-deferred-dir-${kind}`
      const rootID = `ses_hless_dir_${kind}`
      const wsA = `ws_hless_explicit_${kind}`
      const reqID = kind === "permission" ? `per_hless_dir_${kind}` : `que_hless_dir_${kind}`

      // Buffer an untagged directory-only event (registering dir-only preflight route) AND a
      // workspace-tagged deferred permission/question for the same request ID.
      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        {
          directory: dirA,
          payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "busy" } } },
        },
        kind === "permission"
          ? {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "permission.asked",
                properties: {
                  id: reqID,
                  sessionID: rootID,
                  permission: "bash",
                  patterns: ["echo hi"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "question.asked",
                properties: {
                  id: reqID,
                  sessionID: rootID,
                  questions: [{ question: "proceed?", header: "h", options: [] }],
                },
              },
            },
      ])

      let replyCalls = 0
      const pendingPerm = [{ id: reqID, sessionID: rootID, permission: "bash", patterns: ["echo hi"], metadata: {}, always: [] }]
      const pendingQue = [{ id: reqID, sessionID: rootID, questions: [{ question: "proceed?", header: "h", options: [] }] }]

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: kind === "permission" ? pendingPerm : [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onQuestionList: async () => ({
          data: kind === "question" ? pendingQue : [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onPermissionReply: async () => {
          replyCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onQuestionReject: async () => {
          replyCalls += 1
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `headerless dir conflict ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(replyCalls).toBe(0)
      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain(`with explicit workspace ${wsA} conflicts with route`)
    }
  })

  test("executeNonInteractive rejects non-fixed conflicting scope on unacknowledged HTTP 200 reply before learning scope", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-unack-200-conflict-${kind}`
      const rootID = `ses_unack_200_${kind}`
      const wsA = `ws_unack_a_${kind}`
      const wsB = `ws_unack_b_${kind}`
      const hdrNonFixedB = encodeScopeHeader(dirA, wsB, false)
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let replyCalls = 0

      const unackReply = async () => {
        replyCalls += 1
        // HTTP 200 with body false (`okReply === false`) and conflicting non-fixed scope B
        return {
          data: false,
          error: undefined,
          response: new Response("false", { status: 200, headers: { [SCOPE_HEADER]: hdrNonFixedB } }),
        }
      }

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionReply: unackReply,
        onQuestionReject: unackReply,
        onAbort: async () => {
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: { type: "session.status", properties: { sessionID: rootID, status: { type: "idle" } } },
            })
            sse.push({
              directory: dirA,
              payload: { type: "session.tree.activity", properties: { rootID, sessionID: rootID, active: 0 } },
            })
            sse.close()
          })
          return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
        },
        onPromptAsync: async (req) => {
          const messageID = typeof req.messageID === "string" ? req.messageID : `msg_unack_${kind}`
          queueMicrotask(() => {
            sse.push({
              directory: dirA,
              payload: {
                type: "session.tree.activity",
                properties: { rootID, sessionID: rootID, active: 1, messageID },
              },
            })
            if (kind === "permission") {
              sse.push({
                directory: dirA,
                workspace: wsA,
                payload: {
                  type: "permission.asked",
                  properties: {
                    id: `per_unack_${kind}`,
                    sessionID: rootID,
                    permission: "bash",
                    patterns: ["echo hi"],
                    metadata: {},
                    always: [],
                  },
                },
              })
            }
            if (kind === "question") {
              sse.push({
                directory: dirA,
                workspace: wsA,
                payload: {
                  type: "question.asked",
                  properties: {
                    id: `que_unack_${kind}`,
                    sessionID: rootID,
                    questions: [{ question: "ok?", header: "ok", options: [] }],
                  },
                },
              })
            }
          })
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `unack 200 conflict ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(replyCalls).toBe(1)
      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain("instead of explicit workspace scope")
    }
  })

  test("executeNonInteractive rejects unconfirmed preflight HTTP 200 reply carrying a malformed scope header", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-preflight-malformed-hdr-${kind}`
      const rootID = `ses_pf_malformed_${kind}`
      const reqID = kind === "permission" ? `per_pf_malformed_${kind}` : `que_pf_malformed_${kind}`
      const sse = makeEventStream([{ directory: "global", payload: { type: "server.connected", properties: {} } }])
      let promptSubmitted = false
      let replyCalls = 0
      const pendingPerm = [{ id: reqID, sessionID: rootID, permission: "bash", patterns: ["echo hi"], metadata: {}, always: [] }]
      const pendingQue = [{ id: reqID, sessionID: rootID, questions: [{ question: "ok?", header: "ok", options: [] }] }]

      const malformedReply = async () => {
        replyCalls += 1
        return {
          data: true,
          error: undefined,
          response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: "not-valid-json" } }),
        }
      }

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: undefined },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: kind === "permission" ? pendingPerm : [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onQuestionList: async () => ({
          data: kind === "question" ? pendingQue : [],
          error: undefined,
          response: new Response("[]", { status: 200 }),
        }),
        onPermissionReply: malformedReply,
        onQuestionReject: malformedReply,
        onPromptAsync: async () => {
          promptSubmitted = true
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `preflight malformed header ${kind}` }],
          initialRoute: { directory: dirA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(replyCalls).toBe(1)
      expect(promptSubmitted).toBe(false)
      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain("returned without valid scope header")
    }
  })

  test("executeNonInteractive fails preflight when both lists return empty from a different non-fixed workspace than deferred SSE request", async () => {
    for (const kind of ["permission", "question"] as const) {
      const dirA = `/tmp/ni-empty-wrong-ws-${kind}`
      const rootID = `ses_empty_wrong_ws_${kind}`
      const wsA = `ws_deferred_a_${kind}`
      const wsB = `ws_other_b_${kind}`
      const reqID = kind === "permission" ? `per_empty_wrong_${kind}` : `que_empty_wrong_${kind}`
      const hdrNonFixedB = encodeScopeHeader(dirA, wsB, false)
      let promptSubmitted = false

      const sse = makeEventStream([
        { directory: "global", payload: { type: "server.connected", properties: {} } },
        kind === "permission"
          ? {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "permission.asked",
                properties: {
                  id: reqID,
                  sessionID: rootID,
                  permission: "bash",
                  patterns: ["echo hi"],
                  metadata: {},
                  always: [],
                },
              },
            }
          : {
              directory: dirA,
              workspace: wsA,
              payload: {
                type: "question.asked",
                properties: {
                  id: reqID,
                  sessionID: rootID,
                  questions: [{ question: "ok?", header: "ok", options: [] }],
                },
              },
            },
      ])

      const client = makeMockClient(sse, "", {
        onSessionGet: async ({ sessionID }) => ({
          data: { id: sessionID, directory: dirA, workspaceID: wsA },
          error: undefined,
          response: new Response("{}", { status: 200 }),
        }),
        onPermissionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrNonFixedB } }),
        }),
        onQuestionList: async () => ({
          data: [],
          error: undefined,
          response: new Response("[]", { status: 200, headers: { [SCOPE_HEADER]: hdrNonFixedB } }),
        }),
        onPromptAsync: async () => {
          promptSubmitted = true
          return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
        },
      })

      const out = await runWithCapturedOutput(() =>
        executeNonInteractive({
          client,
          sessionID: rootID,
          format: "json",
          attach: false,
          autoShare: false,
          share: false,
          auto: true,
          thinking: false,
          parts: [{ type: "text", text: `empty wrong ws ${kind}` }],
          initialRoute: { directory: dirA, workspace: wsA },
          initialSawScopeHeader: false,
          httpFetch: asFetch(async () => new Response("{}", { status: 200 })),
          sseFetch: asFetch(async () => new Response("", { status: 200 })),
        }),
      )
      sse.close()

      expect(promptSubmitted).toBe(false)
      expect(out.exitCode).toBe(1)
      expect(`${out.stdout}\n${out.stderr}`).toContain(`for explicit workspace ${wsA} was not reconciled in scope`)
    }
  })

  test("executeNonInteractive rejects conflicting multiple deferred explicit workspaces even when that request disappeared from both pending lists", async () => {
    const dirA = "/tmp/ni-conflicting-absent-a"
    const wsA = "wrk_conf_abs_a"
    const wsB = "wrk_conf_abs_b"
    const rootID = "ses_conf_abs_root"
    const hdrWsA = encodeScopeHeader(dirA, wsA, false)
    const hdrWsB = encodeScopeHeader(dirA, wsB, false)
    let questionRejectCalls = 0
    let promptSubmitted = false
    let sessionGetCount = 0

    const sse = makeEventStream([
      { directory: "global", payload: { type: "server.connected", properties: {} } },
      // First deferred permission perm_gone arrives from initial trusted workspace wsA
      {
        directory: dirA,
        workspace: wsA,
        payload: {
          type: "permission.asked",
          properties: { id: "perm_gone", sessionID: rootID, permission: "bash", patterns: ["echo 1"], always: [] },
        },
      },
      // Session moves to wsB so both wsA and wsB are trusted for rootID
      {
        directory: dirA,
        workspace: wsB,
        payload: {
          type: "session.next.moved",
          properties: { sessionID: rootID, location: { directory: dirA, workspaceID: wsB } },
        },
      },
      // Second deferred permission perm_gone (same ID, same session) arrives from wsB
      {
        directory: dirA,
        workspace: wsB,
        payload: {
          type: "permission.asked",
          properties: { id: "perm_gone", sessionID: rootID, permission: "bash", patterns: ["echo 1"], always: [] },
        },
      },
    ])

    const client = makeMockClient(sse, hdrWsA, {
      onSessionGet: async ({ sessionID }) => {
        sessionGetCount += 1
        // Hydration GET returns wsA; move confirmation GET returns wsB
        const ws = sessionGetCount <= 1 ? wsA : wsB
        return {
          data: { id: sessionID, directory: dirA, workspaceID: ws },
          error: undefined,
          response: new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: ws === wsB ? hdrWsB : hdrWsA } }),
        }
      },
      // perm_gone has already disappeared from both lists, while an unrelated question q_live remains pending
      onPermissionList: async ({ workspace }) => ({
        data: [],
        error: undefined,
        response: new Response("[]", {
          status: 200,
          headers: { [SCOPE_HEADER]: workspace === wsB ? hdrWsB : hdrWsA },
        }),
      }),
      onQuestionList: async ({ workspace }) => ({
        data:
          workspace === wsA
            ? [
                {
                  id: "q_live",
                  sessionID: rootID,
                  questions: [{ question: "still here?", header: "q", options: [] }],
                },
              ]
            : [],
        error: undefined,
        response: new Response("[]", {
          status: 200,
          headers: { [SCOPE_HEADER]: workspace === wsB ? hdrWsB : hdrWsA },
        }),
      }),
      onQuestionReject: async () => {
        questionRejectCalls += 1
        return { data: true, error: undefined, response: new Response("true", { status: 200, headers: { [SCOPE_HEADER]: hdrWsA } }) }
      },
      onPromptAsync: async () => {
        promptSubmitted = true
        return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: rootID,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: true,
        thinking: false,
        parts: [{ type: "text", text: "conflicting absent deferred" }],
        initialRoute: { directory: dirA, workspace: wsA },
        initialSawScopeHeader: true,
        initialScopeHeader: hdrWsA,
        httpFetch: asFetch(async () => new Response("{}", { status: 200, headers: { [SCOPE_HEADER]: hdrWsA } })),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )
    sse.close()

    expect(questionRejectCalls).toBe(0)
    expect(promptSubmitted).toBe(false)
    expect(out.exitCode).toBe(1)
    expect(`${out.stdout}\n${out.stderr}`).toContain("received conflicting deferred explicit workspaces")
  })

  test("executeNonInteractive move prefetch does not mutate scope state or trigger premature abort before FIFO head validation", async () => {
    const dirA = "/tmp/ni-move-prefetch-no-premut"
    const wsB = "wrk_move_target_b"
    const wsC = "wrk_move_body_c"
    const hdrWsB = encodeScopeHeader(dirA, wsB, false)
    const rootID = "ses_move_prefetch_no_premut"

    const sse = makeEventStream([
      { directory: "global", payload: { type: "server.connected", properties: {} } },
    ])
    let abortCalls = 0
    let getCount = 0
    let permReplyCalls = 0
    let moveGetSawPermReply = false

    const client = makeMockClient(sse, "", {
      onSessionGet: async ({ sessionID }, opts) => {
        getCount += 1
        // Exercise the exact fetch wrapper passed by startSingleMovePrefetch (movePrefetchFetch)
        if (getCount === 1) {
          return {
            data: { id: sessionID, directory: dirA },
            error: undefined,
            response: new Response("{}", { status: 200 }),
          }
        }
        moveGetSawPermReply = permReplyCalls === 1
        const rawRes = await (opts?.fetch ?? globalThis.fetch)("http://localhost/session/" + String(sessionID))
        const data = (await rawRes.json()) as { id: string; directory: string; workspaceID?: string }
        return { data, error: undefined, response: rawRes }
      },
      onPermissionList: async () => ({
        data: [],
        error: undefined,
        response: new Response("[]", { status: 200 }),
      }),
      onQuestionList: async () => ({
        data: [],
        error: undefined,
        response: new Response("[]", { status: 200 }),
      }),
      onPermissionReply: async () => {
        permReplyCalls += 1
        return {
          data: true,
          error: undefined,
          response: new Response("true", { status: 200 }),
        }
      },
      onAbort: async () => {
        abortCalls += 1
        return { data: true, error: undefined, response: new Response("true", { status: 200 }) }
      },
      onPromptAsync: async (req) => {
        const msgID = String(req.messageID)
        // 1) Admit request on stream using the generated messageID, 2) send a live permission answered headerless
        // (sets acceptedHeaderlessConfirmedReply), 3) emit foreign move to wsB whose confirmation GET carries
        // x-opencode-scope header AND mismatched body wsC.
        setTimeout(() => {
          sse.push({
            directory: dirA,
            payload: {
              type: "session.tree.activity",
              properties: { rootID, sessionID: rootID, active: 1, messageID: msgID },
            },
          })
          sse.push({
            directory: dirA,
            payload: {
              type: "permission.asked",
              properties: { id: "perm_hdrless_1", sessionID: rootID, permission: "bash", patterns: ["ls"], always: [] },
            },
          })
          setTimeout(() => {
            sse.push({
              directory: dirA,
              workspace: wsB,
              payload: {
                type: "session.next.moved",
                properties: { sessionID: rootID, location: { directory: dirA, workspaceID: wsB } },
              },
            })
          }, 25)
        }, 5)
        return { data: undefined, error: undefined, response: new Response(null, { status: 204 }) }
      },
    })

    const out = await runWithCapturedOutput(() =>
      executeNonInteractive({
        client,
        sessionID: rootID,
        format: "json",
        attach: false,
        autoShare: false,
        share: false,
        auto: true,
        thinking: false,
        parts: [{ type: "text", text: "move prefetch body mismatch" }],
        initialRoute: { directory: dirA },
        initialSawScopeHeader: false,
        httpFetch: asFetch(
          async () =>
            new Response(JSON.stringify({ id: rootID, directory: dirA, workspaceID: wsC }), {
              status: 200,
              headers: { [SCOPE_HEADER]: hdrWsB },
            }),
        ),
        sseFetch: asFetch(async () => new Response("", { status: 200 })),
      }),
    )
    sse.close()

    expect(out.exitCode).toBe(1)
    expect(permReplyCalls).toBe(1)
    expect(moveGetSawPermReply).toBe(true)
    expect(abortCalls).toBe(0)
    expect(`${out.stdout}\n${out.stderr}`).toContain(`server reports ${wsC}`)
    expect(`${out.stdout}\n${out.stderr}`).not.toContain("after accepting a confirmed reply without a scope header")
  })

  test("makeBaseRunLoopInput helper verifies expected-scope header constant", () => {
    expect(EXPECTED_SCOPE_HEADER).toBe("x-opencode-expected-scope")
    expect(evaluateRunLoop(makeBaseRunLoopInput({ treeActive: 0 }))).toBe("finish_clean")
    expect(evaluateRunLoop(makeBaseRunLoopInput({ treeActive: 0, hasError: true }))).toBe("finish_error")
    expect(evaluateRunLoop(makeBaseRunLoopInput({ streamClosed: true }))).toBe("finish_error")
    expect(
      evaluateRunLoop(makeBaseRunLoopInput({ aborting: true, abortReason: "ceiling", abortGraceExpired: true })),
    ).toBe("finish_abandoned")
  })
})
