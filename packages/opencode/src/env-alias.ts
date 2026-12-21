// Environment variable aliasing for the fcode rename.
//
// Users can configure fcode with either FCODE_* (new) or OPENCODE_* (legacy
// fallback). This module copies set FCODE_X values onto OPENCODE_X — but only
// when OPENCODE_X itself is unset, so an explicit legacy variable always wins
// and existing scripts/test harnesses keep their exact behavior.
//
// This module MUST keep zero src imports: ESM evaluates every imported module
// body before the importer's module body, so the copy below must run before
// any module-level `process.env.OPENCODE_*` read anywhere else. index.ts
// places `import "./env-alias"` first among its own imports for that reason
// (the earliest env-reading chain is cli/heap.ts -> core/flag, which reads
// its keys at module evaluation time).

const ALIASES: [fcodeKey: string, openCodeKey: string][] = [
  // User-facing switches registered in core/src/flag/flag.ts, plus the
  // OPENCODE_EXPERIMENTAL_* keys served through RuntimeFlags (same env
  // surface). Generated from flag.ts; keep in sync via the alignment test.
  ["FCODE_AUTO_HEAP_SNAPSHOT", "OPENCODE_AUTO_HEAP_SNAPSHOT"],
  ["FCODE_GIT_BASH_PATH", "OPENCODE_GIT_BASH_PATH"],
  ["FCODE_CONFIG", "OPENCODE_CONFIG"],
  ["FCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_CONTENT"],
  ["FCODE_CONFIG_DIR", "OPENCODE_CONFIG_DIR"],
  ["FCODE_DISABLE_AUTOUPDATE", "OPENCODE_DISABLE_AUTOUPDATE"],
  ["FCODE_DISABLE_PRUNE", "OPENCODE_DISABLE_PRUNE"],
  ["FCODE_DISABLE_TERMINAL_TITLE", "OPENCODE_DISABLE_TERMINAL_TITLE"],
  ["FCODE_SHOW_TTFD", "OPENCODE_SHOW_TTFD"],
  ["FCODE_DISABLE_AUTOCOMPACT", "OPENCODE_DISABLE_AUTOCOMPACT"],
  ["FCODE_DISABLE_MODELS_FETCH", "OPENCODE_DISABLE_MODELS_FETCH"],
  ["FCODE_DISABLE_MOUSE", "OPENCODE_DISABLE_MOUSE"],
  ["FCODE_FAKE_VCS", "OPENCODE_FAKE_VCS"],
  ["FCODE_SERVER_PASSWORD", "OPENCODE_SERVER_PASSWORD"],
  ["FCODE_SERVER_USERNAME", "OPENCODE_SERVER_USERNAME"],
  ["FCODE_DISABLE_FFF", "OPENCODE_DISABLE_FFF"],
  ["FCODE_EXPERIMENTAL_FILEWATCHER", "OPENCODE_EXPERIMENTAL_FILEWATCHER"],
  ["FCODE_EXPERIMENTAL_DISABLE_FILEWATCHER", "OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER"],
  ["FCODE_EXPERIMENTAL", "OPENCODE_EXPERIMENTAL"],
  ["FCODE_EXPERIMENTAL_EVENT_SYSTEM", "OPENCODE_EXPERIMENTAL_EVENT_SYSTEM"],
  ["FCODE_EXPERIMENTAL_WORKSPACES", "OPENCODE_EXPERIMENTAL_WORKSPACES"],
  ["FCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS", "OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS"],
  ["FCODE_EXPERIMENTAL_CODE_MODE", "OPENCODE_EXPERIMENTAL_CODE_MODE"],
  ["FCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT", "OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT"],
  ["FCODE_EXPERIMENTAL_LSP_TOOL", "OPENCODE_EXPERIMENTAL_LSP_TOOL"],
  ["FCODE_EXPERIMENTAL_LSP_TY", "OPENCODE_EXPERIMENTAL_LSP_TY"],
  ["FCODE_EXPERIMENTAL_NATIVE_LLM", "OPENCODE_EXPERIMENTAL_NATIVE_LLM"],
  ["FCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX", "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX"],
  ["FCODE_EXPERIMENTAL_OXFMT", "OPENCODE_EXPERIMENTAL_OXFMT"],
  ["FCODE_EXPERIMENTAL_PARALLEL", "OPENCODE_EXPERIMENTAL_PARALLEL"],
  ["FCODE_EXPERIMENTAL_PLAN_MODE", "OPENCODE_EXPERIMENTAL_PLAN_MODE"],
  ["FCODE_EXPERIMENTAL_REFERENCES", "OPENCODE_EXPERIMENTAL_REFERENCES"],
  ["FCODE_EXPERIMENTAL_WEBSOCKETS", "OPENCODE_EXPERIMENTAL_WEBSOCKETS"],
  ["FCODE_EXPERIMENTAL_ICON_DISCOVERY", "OPENCODE_EXPERIMENTAL_ICON_DISCOVERY"],
  ["FCODE_EXPERIMENTAL_EXA", "OPENCODE_EXPERIMENTAL_EXA"],
  ["FCODE_ENABLE_EXA", "OPENCODE_ENABLE_EXA"],
  ["FCODE_ENABLE_EXPERIMENTAL_MODELS", "OPENCODE_ENABLE_EXPERIMENTAL_MODELS"],
  ["FCODE_ENABLE_PARALLEL", "OPENCODE_ENABLE_PARALLEL"],
  ["FCODE_ENABLE_QUESTION_TOOL", "OPENCODE_ENABLE_QUESTION_TOOL"],
  ["FCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_CLAUDE_CODE"],
  ["FCODE_DISABLE_CLAUDE_CODE_PROMPT", "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"],
  ["FCODE_DISABLE_CLAUDE_CODE_SKILLS", "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS"],
  // Non-Flag user-facing direct reads (from the 92-name survey; the machine/
  // internal keys — build defines, OPENCODE_TEST_*, server handshake,
  // process contracts — are intentionally absent).
  ["FCODE_DB", "OPENCODE_DB"],
  ["FCODE_DISABLE_CHANNEL_DB", "OPENCODE_DISABLE_CHANNEL_DB"],
  ["FCODE_PRINT_LOGS", "OPENCODE_PRINT_LOGS"],
  ["FCODE_LOG_LEVEL", "OPENCODE_LOG_LEVEL"],
  ["FCODE_AUTH_CONTENT", "OPENCODE_AUTH_CONTENT"],
  ["FCODE_RUN_AGENT_WAIT_MS", "OPENCODE_RUN_AGENT_WAIT_MS"],
  ["FCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_DISABLE_PROJECT_CONFIG"],
  ["FCODE_API_KEY", "OPENCODE_API_KEY"],
  ["FCODE_MODELS_PATH", "OPENCODE_MODELS_PATH"],
  ["FCODE_MODELS_URL", "OPENCODE_MODELS_URL"],
  // User-facing flags served through RuntimeFlags (effect Config, same env
  // surface as Flag) — kept explicit here so the alias covers them before
  // any ConfigProvider snapshot. OPENCODE_PURE backs the user-facing
  // `--pure` flag (review round 2, P2-4: the first version filed it under
  // "process-internal identity", which it is not). It has two readers with
  // different parsers — Flag.OPENCODE_PURE (`truthy`: "true"/"1") and
  // RuntimeFlags.pure (Config.boolean: true/yes/on/1/y and their negatives,
  // case-sensitive, anything else is a SchemaError at layer build) — so
  // "0"/"false"/"1"/"true" agree everywhere and are the only values to
  // recommend; `Flag.truthy` alignment is a separate change (independent
  // audit R-6 / decision D-G).
  ["FCODE_PURE", "OPENCODE_PURE"],
  ["FCODE_AUTO_SHARE", "OPENCODE_AUTO_SHARE"],
  ["FCODE_DISABLE_DEFAULT_PLUGINS", "OPENCODE_DISABLE_DEFAULT_PLUGINS"],
  ["FCODE_DISABLE_EMBEDDED_WEB_UI", "OPENCODE_DISABLE_EMBEDDED_WEB_UI"],
  ["FCODE_DISABLE_EXTERNAL_SKILLS", "OPENCODE_DISABLE_EXTERNAL_SKILLS"],
  ["FCODE_DISABLE_LSP_DOWNLOAD", "OPENCODE_DISABLE_LSP_DOWNLOAD"],
  ["FCODE_DISABLE_SHARE", "OPENCODE_DISABLE_SHARE"],
  ["FCODE_ACP_PROFILE", "OPENCODE_ACP_PROFILE"],
  ["FCODE_WEBSEARCH_PROVIDER", "OPENCODE_WEBSEARCH_PROVIDER"],
  ["FCODE_PERMISSION", "OPENCODE_PERMISSION"],
  ["FCODE_TUI_CONFIG", "OPENCODE_TUI_CONFIG"],
]

for (const [fcKey, ocKey] of ALIASES) {
  if (process.env[fcKey] !== undefined && process.env[ocKey] === undefined) {
    process.env[ocKey] = process.env[fcKey]
  }
}
