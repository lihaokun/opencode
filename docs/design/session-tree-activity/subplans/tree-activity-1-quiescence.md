# Subplan: Session Tree Activity & Non-Interactive Quiescence (`tree-activity-1-quiescence`)

## Scope

Implements GitHub Issues **#128** (`fcode run` non-interactive tree quiescence) and **#129** (server-side passive `SessionTreeActivity` over `EventV2`) on the V1 session runtime.

## Modified & Added Files

### Schema & SDK
- `packages/schema/src/session-tree-activity-event.ts` (added)
- `packages/schema/src/event-manifest.ts` (modified)
- `packages/schema/src/agent-event.ts` (deleted)
- `packages/schema/test/session-tree-activity-event.test.ts` (added)
- `packages/sdk/openapi.json` & `packages/sdk/js/src/v2/gen/types.gen.ts` (regenerated)

### Core
- `packages/core/src/drain-guard.ts` (added)
- `packages/core/src/event.ts` (modified)
- `packages/core/src/background-job.ts` (modified)
- `packages/core/src/database/database.ts` (modified — `DrainGuard.trackSqlTransaction`)
- `packages/core/test/drain-guard.test.ts` (added)
- `packages/core/test/event.test.ts` (modified)
- `packages/core/test/background-job.test.ts` (modified)
- `packages/core/test/session-runner-tool-events.test.ts` (modified)

### OpenCode Server, Session Runtime & CLI
- `packages/opencode/src/bus/global.ts`
- `packages/opencode/src/event-v2-bridge.ts`
- `packages/opencode/src/server/shared/scope-header.ts` (added)
- `packages/opencode/src/server/routes/instance/httpapi/handlers/{event.ts,global.ts}`
- `packages/opencode/src/server/routes/instance/httpapi/middleware/{instance-context.ts,workspace-routing.ts}`
- `packages/opencode/src/server/routes/instance/httpapi/server.ts`
- `packages/opencode/src/control-plane/{workspace.ts,workspace-context.ts}`
- `packages/opencode/src/effect/{app-runtime.ts,bridge.ts,instance-ref.ts,instance-registry.ts,instance-state.ts,run-service.ts,runner.ts}`
- `packages/opencode/src/session/{tree-activity.ts,run-state.ts,status.ts,prompt.ts}`
- `packages/opencode/src/background/job.ts`
- `packages/opencode/src/agent-management/lifecycle.ts`
- `packages/opencode/src/tool/shell/tasks.ts`
- `packages/opencode/src/permission/index.ts`
- `packages/opencode/src/question/index.ts`
- `packages/opencode/src/cli/cmd/run.ts`
- `packages/opencode/src/cli/cmd/run/non-interactive.ts` (added)
- `packages/opencode/src/cli/error.ts`

### Tests
- `packages/opencode/test/session/{pbt-tree-activity.test.ts,pbt-handoff-cancel.test.ts,prompt.test.ts}`
- `packages/opencode/test/server/{pbt-event-ordering.test.ts,event-ordering-p2.test.ts,httpapi-workspace-routing.test.ts,httpapi-control-plane.test.ts,httpapi-global.test.ts}`
- `packages/opencode/test/effect/instance-state.test.ts`
- `packages/opencode/test/cli/run/{pbt-non-interactive.test.ts,run-process.test.ts}`
- `packages/opencode/test/event-manifest.test.ts`

## Protected Files (Zero Diff Required)

The following files must remain completely untouched relative to `dev`:
1. `packages/opencode/src/tool/shell.ts`
2. `packages/opencode/src/agent-management/inbox.ts`
3. `packages/opencode/src/session/compaction.ts`
4. `packages/opencode/src/session/session.ts`
5. `packages/opencode/src/project/instance-store.ts`
6. `packages/opencode/src/cli/cmd/run/runtime.ts`
7. `packages/core/src/database/sqlite.bun.ts`
8. `packages/core/src/database/migration/**` (and `packages/opencode/migration/**`)

`packages/opencode/config.json` (pre-existing untracked local file) must also remain untouched.

## Acceptance Criteria

- All 4 packages (`schema`, `core`, `client`, `opencode`) pass `bun typecheck` with 0 errors.
- Zero Effect runtime private-internal monkey-patching (`Object.defineProperty` on scope/fiber, `_children`, `_interruptedCause`, `currentLoopCount`, `currentOpCount`).
- Zero `AgentEvent` / `agent.delegation` references across production packages (`packages/schema/src`, `packages/core/src`, `packages/opencode/src`; negative regression assertion retained in `packages/opencode/test/event-manifest.test.ts`).
- Zero style violations (no executable `else`, no explicit `any`, no star or aliased imports).
- All 39 targeted test suites plus `prompt.test.ts` and bounded-concurrency `run-process.test.ts` (`--max-concurrency 6`) pass with 0 failures, including `P-Bench-1 < 200ms` and `P-Bench-2 < 100ms`.
