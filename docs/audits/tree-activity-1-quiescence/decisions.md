# Engineering Decisions — `tree-activity-1-quiescence`

> **Date**: 2026-12-30  
> **Related Audit Report**: [audit-report.md](./audit-report.md)  
> **Contract Expectations**: [expectations.md](./expectations.md)

This document records the architectural and simplification decisions for GitHub Issues **#128** (`fcode run` non-interactive tree quiescence) and **#129** (server-side passive `SessionTreeActivity` + `session.tree.activity` over `EventV2`).

---

## D-1. Passive Mattern Credit Counting Over `EventV2` (Replacing `agent.delegation`)
- **Decision**: Track active work per session tree root in a single passive server-side service (`SessionTreeActivity`) across the four physical work boundaries (`S1a` prompt admission, `S1b` runner loop/shell, `S2` background jobs, `S3` supervised deliveries), broadcast `session.tree.activity` over `EventV2`, and delete `AgentEvent` (`agent.delegation`).
- **Rationale**:
  - Round 2+ `agent_send` wakeups and root background `bash(run_in_background: true)` tasks keep work alive after the root session turns `idle` without emitting `agent.delegation`.
  - Acquiring the successor lease before releasing the predecessor lease eliminates handoff valleys (`active === 0` is reached only when every physical work item and in-flight delivery in the tree has exited) without extra polling or database schema migrations.

## D-2. Pure Public Effect 4 APIs in `DrainGuard` and Runtime Primitives
- **Decision**: Implement `DrainGuard` (`packages/core/src/drain-guard.ts`), `BackgroundJob` (`packages/core/src/background-job.ts`), `InstanceState.makeSync` (`packages/opencode/src/effect/instance-state.ts`), and `Runner` (`packages/opencode/src/effect/runner.ts`) exclusively with public Effect 4 APIs — zero private-internal monkey-patching (`Object.defineProperty` on `Scope`/`Fiber`, `_children`, `_interruptedCause`, `currentLoopCount`, `currentOpCount`).
- **Rationale**:
  - `effect@4.0.0-beta.83` internal fields can change without notice across releases; relying on public `Scope`, `Fiber`, `SynchronizedRef`, `Deferred`, `Context.Reference`, and explicit `DrainGuard.runDrain` waiting-graph edges preserves cycle-safe draining and cancellation guarantees without upgrade fragility.

## D-3. Fail-Closed Dangling Ancestry & Explicit Underflow Diagnostics
- **Decision**: In `SessionTreeActivity.resolveTree`, pin validated `(rootID, ancestors)` while a session holds a live lease (`activeSessionLeases`), and fail closed via `Effect.die` if a cold lookup encounters a missing persisted ancestor row (`visited.length > 0 && row === undefined`). In `tryAcquireSync` release, log an explicit accounting error on underflow instead of clamping to `0` and emitting a spurious `active: 0`, and roll back counters/lease entries if `events.publishSync` throws.
- **Rationale**:
  - Silently attributing a child to a missing ancestor row would split active counts away from the real root and could allow `fcode run` to exit early while descendant work is still active.

## D-4. Strict `SessionStatus(idle) < session.tree.activity(active: 0)` & Replacement-Work Preservation
- **Decision**: Release supervised fiber credits strictly in public `fiber.addObserver` (after child fibers terminate); atomically mark `explicitCancel` and acquire an extra `RunnerLifetime` hold inside `SynchronizedRef.modify` before swapping to `Idle` in `Runner.cancelDetailed` (releasing it in `Effect.ensuring` after `idleIfCurrent` runs in the runner's captured instance/workspace context); enforce exclusive `busyRunnerBySession` reservation across async `onBusy`; guard `DrainGuard.InRunnerHook` re-entry; always rescan root work in `SessionRunState.cancel` filtered to pre-existing, `derivedFromCancel`, or descendant-originated work (across admissions, deliveries, runners, and background jobs); and recheck live domain runner occupancy before emitting any fallback `SessionStatus(idle)`.
- **Rationale**:
  - Guarantees `SessionStatus(idle)` always lands strictly before `active: 0` on natural completion, outer synchronous cancel (`Running`, `Shell`, `ShellThenRun`), runner-less cancel, and self-cancel; eliminates false `0 -> 1` valleys from child-fiber finalizers; catches late child-to-parent deliveries; clears the right directory status map on cross-directory cancel; and preserves independently admitted replacement root runs and replacement root background shells during cancellation wind-down.

## D-5. Conservative Sound Move Confirmation & Preflight Isolation in `non-interactive.ts`
- **Decision**: When an untrusted foreign `session.next.moved` event arrives on `/global/event`, `packages/opencode/src/cli/cmd/run/non-interactive.ts` confirms the move via read-only `GET /session/:id` advancing the per-session confirmation watermark strictly to that move's `eventSeq`, with zero terminal-state move pruning, failing closed unconditionally *before* installing any replacement route whenever `GET` cannot confirm the queued workspace. Workspace-tagged `session.tree.activity` frames are filtered at ingress before buffering. Pre-submission preflight reply failures fail locally without sending `POST /session/:id/abort`.
- **Rationale**:
  - Sound conservative confirmation removes ~5,350 lines of speculative pruning machinery while never silently discarding intermediate output (`A -> B -> C`, including late B output arriving after GET returns C) with exit `0`; incomplete preflight scope-header responses retry via boolean return without inflating `preflightRouteVersion`; and pre-submission failures in `--attach` mode never disrupt pre-existing session work.

## D-6. Minimal `GlobalBus` Materialization & Focused Scope Boundaries
- **Decision**: Materialize `server.instance.disposed` and `global.disposed` via closed schemas (sharing the identical frozen disposal snapshot across system/SSE and immediate/deferred ordinary delivery) and ordinary native frames via standard `JSON.parse(JSON.stringify(...))` inside a slot-reserved non-reentrant FIFO `GlobalBusEmitter`; keep `control-plane/workspace.ts` scoped to dropping remote `session.tree.activity` frames, providing `WorkspaceRef` on live SSE replay, domain-tagging native `workspace.status` and forwarded remote SSE frames via `tagFrameDomain`, domain-filtering workspace event waiters, and enforcing a single total `waitForSync` deadline bounding both DB reads and event waits; keep zero diff on all 8 protected paths (`tool/shell.ts`, `agent-management/inbox.ts`, `session/compaction.ts`, `session/session.ts`, `project/instance-store.ts`, `cli/cmd/run/runtime.ts`, `packages/core/src/database/sqlite.bun.ts`, `packages/core/src/database/migration` / `packages/opencode/migration`) and leave `packages/opencode/config.json` untouched; defer `#130`, `#131`, and `#132` explicitly.
- **Rationale**: Keeps the diff focused squarely on `#128` and `#129`, avoids reimplementing JSON serialization or duplicating workspace/abort caches, and leaves unrelated subsystems untouched.
