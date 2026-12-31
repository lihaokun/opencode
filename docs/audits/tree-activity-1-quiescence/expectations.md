# Verification Expectations — Session Tree Activity & Non-Interactive Quiescence

## 1. Wire Contract (`session-tree-activity-event.schema.json`)

- `session.tree.activity` payload validates strictly against Draft 2020-12 JSON Schema in `docs/audits/tree-activity-1-quiescence/session-tree-activity-event.schema.json` across all 16 test vectors (`V01`–`V16`).
- `messageID` is present only on prompt admission (`S1a`) and omitted (never `null`) on all other acquires and all releases.
- `AgentEvent` / `agent.delegation` is removed from `packages/schema` and the public manifest.
- Remote workspace SSE parsing (`packages/opencode/src/control-plane/workspace.ts`) and native global SSE framing (`handlers/global.ts`) drop forged/remote `session.tree.activity` frames.

## 2. Tree Activity Invariants (`PBT-1` & Benchmarks)

- **PBT-1 (`test/session/pbt-tree-activity.test.ts`, seed `128129`, 200 runs):** Arbitrary multi-tree acquire/release/double-release sequences match an independent reference count model exactly; active counts never go negative; double release is a strict no-op; all active roots drain to `0`.
- **Same-DB domain sharing & isolation:** Two runtimes opening the same SQLite path share tree activity counts and observe identical `session.tree.activity` sequences; `:memory:` runtimes remain isolated; disposing one runtime rejects late acquires on that runtime while leaving sibling runtimes operational.
- **Fail-closed dangling ancestry & active-lease pinning:** Cold `resolveTree` on a session whose `parent_id` references a missing ancestor row dies with a diagnostic error instead of re-rooting; a live active lease preserves its validated `(rootID, ancestors)` even if ancestor DB rows disappear mid-flight.
- **Publish-failure rollback & underflow safety:** If `events.publishSync` throws during `tryAcquireSync`, counters and active lease records roll back cleanly. Release underflow logs an error and never emits a spurious `active: 0`.
- **Performance budgets:**
  - `P-Bench-1`: 10,000 synchronous `tryAcquireSync` + `release` cycles complete in `< 200 ms`.
  - `P-Bench-2`: 10,000 cached `resolveRoot` lookups on a depth-8 tree complete in `< 100 ms`.

## 3. Handoff, Ordering & Cycle-Safe Cancel Invariants (`PBT-2`)

- **PBT-2 (`test/session/pbt-handoff-cancel.test.ts`, seed `128129`, 30 runs via `asyncProperty`):** Interleaved S1a prompt admissions, S1b runs/shells, S2 background jobs, S3 deliveries, and root cancellations permit only interruption or `Session.BusyError` failures (zero arbitrary failures or defects), emit positive activity for non-cancel work, preserve `active >= 0`, drain to `active: 0`, and leave 0 leaked waiting edges, 0 active roots, 0 active admissions, and 0 active cancel owners/scans.
- **Zero-valley transitions & physical fiber completion:** `Shell -> ShellThenRun -> Running` promotion keeps `active >= 1` until final run completion (and failed `ShellThenRun` promotion via throwing `acquireLease` settles cleanly without wedging the runner); supervised fibers release leases strictly in `fiber.addObserver` after child-fiber interruption finalizers complete.
- **Strict `SessionStatus(idle) < active: 0`:** Verified on natural run completion, outer synchronous cancel (`Running`), shell cancel (`Shell`), and queued shell cancel (`ShellThenRun`).
- **Cycle-safe draining, exclusive reservation & replacement preservation:** Live 2-runner mutual cancel (asserting both cancel entries execute), runner self-cancel, `BackgroundJob` self-wait/self-cancel (including through `withPromptAdmission`), and cross-directory exclusive `busyRunnerBySession` reservation during async `onBusy` all work without deadlock or double-execution; cross-directory cancel clears the original runner directory status map; late descendant-originated deliveries to root during cancel are caught and drained; replacement root runs and replacement root background shells started during blocked child cancellation survive; `drainBarrierNode` LIFO disposal never deadlocks with live leases.
- **Cancellation-shielded persistence boundary (`beginPersistence`):** Real durable SQLite `EventV2.publish` commits the actual `EventTable` row uninterruptibly even under concurrent cancellation, while real async post-commit listeners flush only when admission is not cancelled.
- **SQL transaction guard:** Guarded `SessionRunState`, `Runner`, `BackgroundJob`, and `DrainGuard.runDrain` calls fail closed inside an active SQLite transaction.
- **Scope-isolated `Permission` & `Question`:** Pending requests are isolated by workspace scope, enforce atomic single-winner `reply`/`reject`, preserve replacement workspace buckets on cleanup, and settle pending `ask` deferreds even when reply listeners defect.

## 4. Event Ordering & HTTP Scope Contract (`PBT-3` & P2 Suite)

- **PBT-3 (`test/server/pbt-event-ordering.test.ts`, seed `128129`, 200 runs):** Concurrent durable SQLite event publishes (`TestDurableEvent`) interleaved with synchronous live publishes (`TestLiveEvent`) across dual same-DB runtimes preserve completeness and identical total order across both runtimes and `GlobalBus`.
- **`GlobalBus` FIFO & isolation (`test/server/event-ordering-p2.test.ts`):** Re-entrant emitters preserve strict FIFO order; system/native listeners (`onSystemEvent`) and deferred FIFO flushes (`flushOrdinary`) remain isolated from throwing listeners, while direct `emit()` ordinary `"event"` throws surface after draining queued FIFO items; `server.instance.disposed` and `global.disposed` serialize via closed schemas; unserializable frames drop safely; aborted `/event` and `/global/event` SSE streams release subscriptions immediately.
- **HTTP scope headers & persisted session routing:** `x-opencode-scope` encodes ASCII-safe `["dir"|"ws", value, fixed]` tuples; mismatched or empty `x-opencode-expected-scope` headers fail closed with HTTP `409` and the actual `x-opencode-scope` header; persisted session workspace placement takes precedence over conflicting `?workspace=` query parameters.

## 5. Non-Interactive CLI Quiescence (`PBT-4` & Process E2E)

- **PBT-4 (`test/cli/run/pbt-non-interactive.test.ts`, seed `128129`, 300 runs):** `evaluateRunLoop` is total over the state space, genuinely exercises all 4 outcomes (`finish_clean`, `continue`, `finish_error`, `finish_abandoned`), and never returns `finish_clean` while `treeActive !== 0`, `selectedBusy`, `pendingReplies > 0`, `hasError`, `aborting`, `httpFailed`, or `phase === "buffering"`.
- **Conservative move confirmation:** Queued foreign `session.next.moved` events confirm via read-only `GET /session/:id` advancing the confirmation watermark strictly to each move's `eventSeq` (`A -> B -> C` preserved in FIFO order, zero terminal-state move pruning); whenever `GET` cannot confirm the queued workspace (including when B's output arrives over SSE *after* `GET` returns C), confirmation fails closed unconditionally before installing any replacement route.
- **Preflight retry, foreign activity isolation & ceiling:** Incomplete preflight scope-header responses retry cleanly via boolean return (`permListCalls >= 2`) without corrupting route versioning and include `x-opencode-expected-scope` on replies; foreign workspace-tagged `session.tree.activity` frames are ignored; ceiling expiration aborts cleanly with exit code `1`; pre-submission preflight reply failures in `--attach` mode fail locally without aborting pre-existing session work.
- **Process E2E (`test/cli/run/run-process.test.ts`):** All 31 real-process CLI tests pass when run with bounded concurrency (`--max-concurrency 6`).

## 6. Hygiene & Structural Gates

- Zero Effect private-internal monkey-patching across `packages/`.
- Zero `AgentEvent` / `agent.delegation` references across production packages (`packages/schema/src`, `packages/core/src`, `packages/opencode/src`; negative regression assertion retained in `packages/opencode/test/event-manifest.test.ts`).
- Zero diff on the 8 protected files and untouched `packages/opencode/config.json`.
- Zero AST hygiene violations on introduced/modified code (no executable `else`, no explicit `any`, no star/aliased imports across the 52-file AST gate; pre-existing unchanged lines on `dev` such as `run-process.test.ts` are untouched).
- All 4 packages (`schema`, `core`, `client`, `opencode`) pass `bun typecheck`.
