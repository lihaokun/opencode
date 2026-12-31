# Session Tree Activity & Non-Interactive CLI Quiescence — Architecture

## 1. Problem & Goals

This design addresses GitHub Issues **#128** and **#129**:

- **G1 (Non-interactive quiescence — #128):** `fcode run` / `opencode run` must not exit prematurely when the root session turns `idle` while delegated child subagents, background shell tasks, or asynchronous completion deliveries are still running. It must terminate cleanly once the entire session tree reaches quiescence.
- **G2 (Passive server-side activity signal — #129):** Introduce a single process-local, passive server-side service (`SessionTreeActivity`) that tracks active work leases per session tree root and emits `session.tree.activity` (`{ rootID, sessionID, active, messageID? }`) over `EventV2`.
- **G3 (Exact event ordering & lease handoff):** Guarantee zero false-zero valleys across lease handoffs (`Prompt admission -> Runner -> ShellThenRun -> Running`, `BackgroundJob`, `Delivery`), strict `SessionStatus(idle) < session.tree.activity(active: 0)` ordering, and identical per-domain order for applicable events across `EventV2.onPublishedSync`, `EventV2Bridge`, `/event` (directory/workspace-filtered), and `/global/event` (domain-wide), while keeping host-local `EventV2.allBounded` / `all` / `subscribe` / `listen` isolated between independent embedded hosts sharing a SQLite file.
- **G4 (Clean scope & modularity):** Remove ad-hoc `AgentEvent` / `agent.delegation` signaling, extract non-interactive run orchestration out of `cli/cmd/run.ts` into `cli/cmd/run/non-interactive.ts`, avoid Effect runtime private-internal monkey-patching, and keep orthogonal issues explicitly out of scope.

### Explicit Non-Goals & Exclusions

- **#130 (V1 concurrent message/part persistence & manual compaction/ID-reuse races):** Orthogonal persistence race fixes; out of scope here.
- **#131 (3-level nested `hasLiveDescendant` intermediate reporting suppression):** Orthogonal agent reporting logic; out of scope here.
- **#132 (`InstanceStore`/`InstanceState` cross-directory & self-disposal context propagation, `tools.ts` detached Promise, `SessionProcessor` 250ms cleanup timeout, MCP/Permission/Question live symlink-swap/cancellation hardening):** Out of scope; `Permission` and `Question` preserve workspace-scoped routing and atomic single-winner replies without runtime symlink-claiming machinery.
- **Cross-process / multi-server remote quiescence:** `session.tree.activity` is process-local to the owning server instance (`H_local`); remote workspace SSE proxies drop foreign `session.tree.activity` frames (`packages/opencode/src/control-plane/workspace.ts`).

---

## 2. Core Algebra: Mattern Credit Counting

Each session tree is identified by its root session ID `rootID` obtained by walking `session.parent_id` up to the root (`MAX_PARENT_HOPS = 1_024`, failing closed if exceeded).

Every active unit of work belonging to any node `sessionID` in the tree holds a synchronous lease `(rootID, sessionID)`:

1. **Acquire (`tryAcquireSync`):** Atomically increments `activeCounts[rootID]` from $n$ to $n + 1$, tracks `(rootID, ancestors)` in `activeSessionLeases[sessionID]`, and synchronously publishes `session.tree.activity { rootID, sessionID, active: n + 1, messageID? }` via `EventV2Bridge`. If `publishSync` throws, the counter and lease maps roll back atomically.
2. **Release (`handle.release()`):** Idempotent. Decrements `activeCounts[rootID]` from $n$ to $n - 1$, removes `rootID` when $n - 1 = 0$, decrements `activeSessionLeases[sessionID]`, and synchronously publishes `session.tree.activity { rootID, sessionID, active: n - 1 }` (omitting `messageID`). Underflow logs an explicit error and refuses to emit a spurious `active: 0`.
3. **Zero-Valley Handoff Rule:** Whenever work transfers from producer $A$ to producer $B$, $B$ acquires its lease *before* $A$ releases its lease ($n \to n + 1 \to n$), guaranteeing `active` never touches `0` mid-transition.

### Four Active Work Producers

| ID | Producer | Scope | Lease Lifecycle |
|---|---|---|---|
| **S1a** | Prompt / Command Admission (`SessionRunState.withPromptAdmission`) | Selected session prompt or slash-command admission | Acquired before persistence (`messageID` attached); released in `ensuring` after handoff to S1b or early exit |
| **S1b** | Runner Execution (`Runner` via `SessionRunState.ensureRunning` / `startShell`) | Active LLM loop (`Running`) or shell turn (`Shell` / `ShellThenRun`) | Acquired on runner start (and for `ShellThenRun` promotion before shell lifetime releases); released in `RunnerLifetime.dec()` strictly *after* `onIdle` (`SessionStatus(idle)`) and `onError` |
| **S2** | Background Jobs (`BackgroundJob` adapter in `packages/opencode/src/background/job.ts`) | Background shell commands (`shell`) and delegated agent jobs (`agent`) | Prepared via `resolveJobRoot` and acquired inside `BackgroundJob.start` critical section; released in `tryFinalize` after all branches and scope finalizers finish |
| **S3** | Supervised Async Deliveries (`SessionRunState.trackDelivery`) | Subagent completion / lifecycle notifications delivered to parent sessions | Acquired before `DrainGuard.forkSupervised` starts the delivery fiber; released in `onRelease` after settlement |

---

## 3. Module Architecture & Dependency Direction

Dependencies flow strictly downward from `packages/schema` -> `packages/core` -> `packages/opencode`, matching `AGENTS.md`:

```mermaid
flowchart TD
  Schema["packages/schema\nSessionTreeActivityEvent + EventManifest"]
  CoreEvent["packages/core/src/event.ts\nDomain-shared EventV2 total order & commit lock"]
  DrainGuard["packages/core/src/drain-guard.ts\nWaiting-edge cycle guard, SQL tx tracking, SyncChannel, forkSupervised"]
  CoreBgJob["packages/core/src/background-job.ts\nProcess-local BackgroundJob lifecycle + lease hooks"]
  GlobalBus["packages/opencode/src/bus/global.ts\nNon-reentrant FIFO GlobalBus + closed-schema disposal snapshots"]
  Bridge["packages/opencode/src/event-v2-bridge.ts\nDomain-shared EventV2Bridge + native fanout"]
  TreeActivity["packages/opencode/src/session/tree-activity.ts\nSessionTreeActivity + DrainBarrierService"]
  InstanceState["packages/opencode/src/effect/instance-state.ts\nInstanceState.makeSync + WorkspaceExplicitRef"]
  Runner["packages/opencode/src/effect/runner.ts\n4-state Runner + zero-valley ShellThenRun + onIdle < release"]
  RunState["packages/opencode/src/session/run-state.ts\nS1a/S1b/S3 orchestration + subtree cancel"]
  BgAdapter["packages/opencode/src/background/job.ts\nS2 adapter + shell task identity cleanup"]
  HttpSse["packages/opencode/src/server/routes/instance/httpapi/\n/event, /global/event, scope-header, workspace routing"]
  CliRun["packages/opencode/src/cli/cmd/run/non-interactive.ts\nPreflight hydration, conservative move confirm, quiescence loop"]

  Schema --> CoreEvent
  Schema --> TreeActivity
  CoreEvent --> Bridge
  GlobalBus --> Bridge
  DrainGuard --> CoreBgJob
  DrainGuard --> InstanceState
  DrainGuard --> Runner
  DrainGuard --> RunState
  Bridge --> TreeActivity
  TreeActivity --> RunState
  TreeActivity --> BgAdapter
  CoreBgJob --> BgAdapter
  InstanceState --> RunState
  InstanceState --> BgAdapter
  Runner --> RunState
  Bridge --> HttpSse
  HttpSse -. SSE + HTTP .-> CliRun
```

---

## 4. Ordering & Shutdown Guarantees

1. **Per-Domain Total Event Order:** All `EventV2` runtimes sharing the same database path share a domain token (`EventV2.domainTokenOf`). Durable post-commit publishes and synchronous live publishes serialize through one FIFO queue per domain, and `EventV2Bridge` fans out native `GlobalBus` frames (such as `server.instance.disposed`) in the same order.
2. **Cancellation-Shielded Persistence (`beginPersistence`):** Prompt persistence runs inside an uninterruptible detached writer fiber with `EventV2.DeferredPostCommitListeners` so independently committed message and part writes finish cleanly if cancellation arrives mid-write; synchronous domain observers (`onPublishedSync`/`listenSync`) still observe committed events in order while deferred asynchronous `EventV2.listen` observers are suppressed and admission interrupts before starting a runner.
3. **`SessionStatus(idle) < active: 0`:** On normal completion, `finishRun` runs `onIdle` before `forkSupervised` calls `onRelease` (`lifetime.dec()` -> `lease.release()`). On explicit cancellation (`Running`, `Shell`, `ShellThenRun`), `Runner.cancelDetailed` atomically marks `explicitCancel` and increments `lifetime` inside `SynchronizedRef.modify` before swapping to `Idle`, executes `onIdle` in the runner's captured instance/workspace context, and releases the extra hold only *after* `onIdle` completes. `SessionRunState.cancel` rechecks live domain runner occupancy before any fallback idle emission and emits idle before delivery draining on runner-less sessions.
4. **Cycle-Safe Draining (`DrainGuard`):** Every blocking drain (`Runner.cancel`, `Runner.ensureRunning`, `Runner.joinIfBusy`, `BackgroundJob.wait`/`cancel`, `SessionRunState.drainDelivery`, `InstanceState.makeSync` disposal) registers an explicit `(waiter -> target)` edge in `DrainGuard.runDrain` using `Effect.uninterruptibleMask` (preserving caller interruptibility while keeping edge acquire/release atomic). Self-cancel, mutual-cancel, and runner-hook re-entry cycles switch to non-blocking asynchronous interruption without deadlocking or leaking edges.
5. **Drain Barrier Shutdown:** `SessionTreeActivity.drainBarrierNode` is registered **last** in `AppLayer` and `Server` layer groups so LIFO scope teardown finalizes it **first**, flipping `shuttingDown = true`, closing producer generation scopes, draining registered producer drains cleanly without deadlocking on active external/cyclic leases, and then running registered post-drain cleanup callbacks (`SessionStatus`).

---

## 5. Trusted Computing Base (TCB) & Explicit Assumptions

The design relies strictly on public Effect 4 APIs and zero Effect private-internal monkey-patching. Its soundness rests on seven explicit assumptions:

- **`H_parent` (Acyclic & intact persisted ancestry):** Session `parent_id` chains are acyclic, bounded to at most `1_024` sessions total (`MAX_PARENT_HOPS = 1_024` enforced on both cold DB walks and cached suffix concatenations in `SessionTreeActivity.resolveTree`, matching CLI `MAX_HOPS = 1_024` visited session cap in `resolveWatchRoot`), and point to existing ancestor rows. While a session holds an active lease, `activeSessionLeases` pins its validated `(rootID, ancestors)` (without polluting `rootCache` for descendants resolved through live pinned ancestors). Cold resolution encountering a dangling `parent_id` or exceeding `1_024` sessions fails closed via `Effect.die` rather than silently re-rooting onto an unvalidated ancestor.
- **`H_local` (Single-process ownership):** All work producers for a watched session tree execute inside the same server process (multi-server / cross-process coordination is outside the scope of this change).
- **`H_cancel` (Cooperative Effect interruption):** Run, shell, job, and delivery fibers honor Effect interruption and finish their finalizers within bounded time.
- **`H_inproc` (Same-domain SQLite sharing):** Co-located runtimes targeting the same SQLite file share in-memory `EventV2` and `SessionTreeActivity` domains keyed by canonical database path; `:memory:` databases receive unique isolated symbol tokens.
- **`H_tx` (No blocking drains inside SQLite transactions):** Guarded mutating/blocking operations (`withPromptAdmission`, `ensureRunning`, `startShell`, `trackDelivery`, `cancel`, `Runner.ensureRunning`/`startShell`/`joinIfBusy`/`cancelDetailed`, `BackgroundJob.start`/`extend`/`wait`/`cancel`/`cancelMatching`, `DrainGuard.runDrain`) fail closed if invoked inside an active `Database.transaction` (`DrainGuard.assertNotInSqlTransaction`). Transaction detection combines `Database.transaction` token wrapping with Effect SQL's documented context-key prefix (`effect/sql/SqlClient/TransactionConnection/`) in `packages/core/src/drain-guard.ts` without any `Fiber` or `Scope` private-internal monkey-patching.
- **`H_hooks` (Side-effect isolation):** `Runner` hooks (`onIdle`, `onBusy`, `onError`) run under `DrainGuard.withRunnerHook` with `Effect.catchCause`, and `shouldReArm` runs under `DrainGuard.withRunnerHook` via `Effect.exit` (routing failures to `onReArmError` and `reportError`), so hook defects cannot wedge the runner state machine or suppress lease release.
- **`H_scope` (Sound conservative CLI confirmation):** When foreign `session.next.moved` frames arrive on `/global/event`, `non-interactive.ts` confirms the move via read-only `GET /session/:id` in strict FIFO order without terminal-state move pruning, and fails closed unconditionally before installing any replacement route whenever `GET` cannot confirm the queued intermediate workspace.
