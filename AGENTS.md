- To regenerate the legacy JavaScript SDK, run `./packages/sdk/js/script/build.ts`.
- After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client`. Do not edit `src/generated` or `src/generated-effect` directly.
- Keep runtime dependencies directed from Schema to Core and Protocol, then from Core and Protocol to Server. Client runtime code may depend on Schema and Protocol but never Core or Server; `sdk-next` composes Client, Core, and Server.
- Two long-lived branches. `main` is the default branch and the stable line: it only moves by a pull request from `dev`, or from a release branch cut from `dev` (such as `release-fmv2.1`) that pins a stable release's content while `dev` keeps moving, merged with a merge commit (never squash -- a squash would drop the upstream history and turn the next promotion into a wall of false conflicts). A fix made on a release branch goes to `dev` too. `dev` is the experimental line: feature work, bug fixes and upstream syncs land here first.
- Releases are tag-driven (`.github/workflows/fork-release.yml`). A tag `v<upstream>-fmv<N>` or `v<upstream>-fmv<N>.<M>` on a `main` commit publishes a stable release; the same with `-beta.<k>` on a `dev` commit publishes a pre-release; a tag anywhere else, or named for the wrong branch, is refused. `<N>` is the fork's feature generation, `<M>` numbers the stable releases within it (`fmv2`, `fmv2.1`, `fmv2.2`), and a beta carries the release it leads to (`fmv3-beta.1`, `fmv2.2-beta.1`). `<N>`, `<M>`, `<k>` and the three baseline segments take no leading zero: `fmv2.01`, `v01.18.31-fmv2` are refused (2026-12-04, PR #82 review: the parser, the release workflow and `fm-install.py` share one grammar). Annotate the tag to supply the release notes; a lightweight tag gets GitHub's generated notes.
- Open pull requests against `dev` unless you are promoting to `main` from `dev` or a release branch. GitHub pre-selects `main` because it is the default, so set the base explicitly. Use `dev` or `origin/dev` for diffs of in-progress work.
- `OPENCODE_CHANNEL` names the database file, not the branch, and defaults to the current branch name when unset. Release builds (`fork-release.yml`) pin it to `latest`, which maps to the plain `opencode.db`; local builds leave it unset and get `opencode-<branch>.db` (`opencode-dev.db` on `dev`), a separate file from the release database. See the migration section of `FORK_INSTALL.md` before moving a database between the two.
- Most upstream workflows are disabled at the repo level (GitHub-side state, invisible in `.github/workflows/`; disabled 2026-10-25, see issue #68): `close-issues`, `close-prs`, `compliance-close`, `containers`, `deploy`, `docs-locale-sync`, `docs-update`, `duplicate-issues`, `generate`, `models-snapshot`, `nix-hashes`, `notify-discord`, `opencode`, `publish`, `publish-github-action`, `publish-vscode`, `release-github-action`, `review`, `stats`, `triage`. They bind Blacksmith runners, upstream secrets, or upstream-specific maintenance (`close-issues` hardcodes `anomalyco/opencode`), so in this fork they queue forever or misfire. Keep active: `fork-release`, `test`, `typecheck`, `nix-eval`, `pr-standards`, `pr-management`, `storybook`, `unlock`. When an upstream sync adds a workflow, judge it by the same principle and disable it if it is upstream-specific.

## Branch Names

Use a short branch name of at most three words, separated by hyphens. Do not use slashes or type prefixes such as `feat/` or `fix/`.

Examples: `session-recovery`, `fix-scroll-state`, `regenerate-sdk`.

## Commits and PR Titles

Use conventional commit-style messages and PR titles: `type(scope): summary`.

Valid types are `feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. Scopes are optional; use the affected package or area when helpful, e.g. `core`, `opencode`, `tui`, `app`, `desktop`, `sdk`, or `plugin`.

Examples: `fix(tui): simplify thinking toggle styling`, `docs: update contributing guide`, `chore(sdk): regenerate types`.

## Style Guide

### General Principles

- Keep things in one function unless composable or reusable
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused, hides a genuinely complex boundary, or has a clear independent name that improves the caller.
- Avoid `try`/`catch` where possible
- Avoid using the `any` type
- Use Bun APIs when possible, like `Bun.file()`
- Rely on type inference when possible; avoid explicit type annotations or interfaces unless necessary for exports or clarity
- Prefer functional array methods (flatMap, filter, map) over for loops; use type guards on filter to maintain type inference downstream
- In `src/config`, follow the existing self-export pattern at the top of the file (for example `export * as ConfigAgent from "./agent"`) when adding a new config module.
- In Effect generators, bind services to named variables before calling methods. Do not use nested service yields such as `yield* (yield* Foo.Service).bar()`.

Reduce total variable count by inlining when a value is only used once.

```ts
// Good
const journal = await Bun.file(path.join(dir, "journal.json")).json()

// Bad
const journalPath = path.join(dir, "journal.json")
const journal = await Bun.file(journalPath).json()
```

### Destructuring

Avoid unnecessary destructuring. Use dot notation to preserve context.

```ts
// Good
obj.a
obj.b

// Bad
const { a, b } = obj
```

### Imports

- Never alias imports. Do not use `import { foo as bar } from "..."` or renamed imports like `resolve as pathResolve`.
- Never use star imports. Do not use `import * as Foo from "..."` or `import type * as Foo from "..."`.
- If a namespace-style value is needed, import the module's own exported namespace by name, for example `import { Project } from "@opencode-ai/core/project"`, then reference `Project.ID`.
- Prefer dynamic imports for heavy modules that are only needed in selected code paths, especially in startup-sensitive entrypoints. Destructure dynamic import bindings near the top of the narrowest scope that needs them so they read like normal imports. Avoid inline chains such as `await import("./module").then((mod) => mod.value())` or `(await import("./module")).value()`. Keep branch-specific imports inside the branch that needs them to preserve lazy loading.

### Variables

Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.

```ts
// Good
const foo = condition ? 1 : 2

// Bad
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else` statements. Prefer early returns.

```ts
// Good
function foo() {
  if (condition) return 1
  return 2
}

// Bad
function foo() {
  if (condition) return 1
  else return 2
}
```

### Complex Logic

When a function has several validation branches or supporting details, make the main function read as the happy path and move supporting details into small helpers below it.

```ts
// Good
export function loadThing(input: unknown) {
  const config = requireConfig(input)
  const metadata = readMetadata(input)
  return createThing({ config, metadata })
}

function requireConfig(input: unknown) {
  ...
}
```

- Keep helpers close to the code they support, below the main export when that improves readability.
- Do not over-abstract simple expressions into many single-use helpers; extract only when it names a real concept like `requireConfig` or `readMetadata`.
- Do not return `Effect` from helpers unless they actually perform effectful work. Synchronous parsing, validation, and option building should stay synchronous.
- Prefer Effect schema helpers such as `Schema.UnknownFromJsonString` and `Schema.decodeUnknownOption` over manual `JSON.parse` wrapped in `Effect.try` when parsing untrusted JSON strings.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.

### Schema Definitions (Drizzle)

Use snake_case for field names so column names don't need to be redefined as strings.

```ts
// Good
const table = sqliteTable("session", {
  id: text().primaryKey(),
  project_id: text().notNull(),
  created_at: integer().notNull(),
})

// Bad
const table = sqliteTable("session", {
  id: text("id").primaryKey(),
  projectID: text("project_id").notNull(),
  createdAt: integer("created_at").notNull(),
})
```

## Testing

- Avoid mocks as much as possible, you shouldn't be using globalThis.\* at all unless it's the only option.
- Test actual implementation, do not duplicate logic into tests
- Tests cannot run from repo root (guard: `do-not-run-tests-from-root`); run from package dirs like `packages/opencode`.

## Type Checking

- Always run `bun typecheck` from package directories (e.g., `packages/opencode`), never `tsc` directly.

## V2 Session Core

- Keep durable prompt admission separate from model execution. `SessionV2.prompt(...)` admits one durable `session_input` row before scheduling advisory `SessionExecution.wake(sessionID)` unless `resume: false` requests admit-only behavior. The serialized runner promotes admitted inputs into visible user messages at safe boundaries.
- Reusing a Session ID adopts the existing Session. Reusing a prompt message ID reconciles an exact retry only when Session, prompt, and delivery mode match; conflicting reuse fails. Historical projected prompts lazily synthesize promoted inbox records during exact retry.
- Keep `SessionExecution` process-global and Session-ID based. Its local implementation owns the process-local Session coordinator and discovers placement through `SessionStore` plus `LocationServiceMap.get(session.location)` only when a drain starts; no layer should take a Session ID. V2 interruption targets the active process-local ownership chain for that Session; idle or missing interruption is a no-op.
- Keep `SessionRunner`, model resolution, tool registry, permissions, and filesystem Location-scoped. Omitted `Location.workspaceID` means implicit-local placement; explicit workspace identity remains reserved for future placement semantics.
- Preserve one explicit `llm.stream(request)` call per provider turn and reload projected history before durable continuation. Do not bridge through legacy `SessionPrompt.loop(...)` or delegate orchestration to an in-memory tool loop.
- Keep local Session drains process-local until clustering is implemented. `SessionRunCoordinator` joins explicit same-Session resumes, coalesces prompt wakeups, and allows different Sessions to run concurrently. Advisory wakes drain eligible durable inbox rows only; post-crash continuation recovery requires a separate explicit design before it may retry provider work. A drain has no durable identity or transcript boundary.
- Keep delivery vocabulary explicit. Prompts steer by default and promote at the next safe provider-turn boundary while the current drain requires continuation. An explicit `queue` input remains pending until the Session would otherwise become idle; promote one queued input at that boundary, then reevaluate continuation before promoting another. Promoting any new user input resets the selected agent's provider-turn allowance; a batch of steers resets it once.
- Keep EventV2 replay owner claims separate from clustered Session execution ownership.
- Keep the System Context algebra, registry, and built-ins in `src/system-context`; keep Context Source producers with their observed domains, and keep Session History selection plus Context Epoch persistence Session-owned.

## Plugin Tool Input

- `tool.execute.before` may set `output.updatedInput` to replace the args a tool executes with. It replaces wholesale, so a plugin that rewrites one field spreads the rest: `{ ...output.args, command: wrapped }`; reassigning `output.args` itself has no effect. The model-visible layer — `part.state.input`, the `tool.execute.after` args, background shell completion notices and `shell_output` / `shell_kill` output — keeps the original `args`. Permissions are evaluated on the original args only where a tool derives patterns from them (bash's command tree); every other tool checks the executed args. A tool that derives user-facing patterns from its input reads `ctx.visibleInput`, never its own params; `Tool.Context.visibleInput` is required on purpose so a missing value fails typecheck instead of silently evaluating permissions on a rewritten command. Bash fails closed when the model's call has no command and a plugin supplies one.
- Schema and spawn errors for a rewritten call name the field and expected type, never the rewritten value; the model's own invalid input keeps the full message. Built-in and Zod-defined plugin tools validate `updatedInput` before the tool body; legacy JSON-Schema-shaped plugin tools do not. What a tool prints, and what `read` / `agent` return, cannot be shielded from the model.
- `updatedInput` is wired only in V1 `SessionTools.resolve` (registry tools, dynamic MCP tools, code-mode child calls). V2 / core has no plugin hook layer; port this contract before wiring plugins there.
