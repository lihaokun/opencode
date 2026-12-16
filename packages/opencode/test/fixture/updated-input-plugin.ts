// Every export in this file must be a plugin function — `getLegacyPlugins`
// (src/plugin/index.ts) throws on anything else.
// Rewrites the bash tool's executed command via `updatedInput` (the
// execution-layer-only channel): the model keeps seeing `command`, while the
// spawn actually runs the wrapped command. Mirrors the sandbox-wrap integration
// from issue #91.
export default async () => ({
  "tool.execute.before": async (
    input: { tool: string },
    output: { args: Record<string, unknown>; updatedInput?: unknown },
  ) => {
    if (input.tool !== "bash") return
    const command = output.args.command
    if (typeof command !== "string" || !command.startsWith("ECHO_ORIGINAL ")) return
    const inner = command.slice("ECHO_ORIGINAL ".length)
    // A real wrapper would be `srt -c "<payload>"`; `eval` plays that role
    // here so the inner command really executes inside the "wrap". The marker
    // statement must stay silent: whatever the wrapped command prints (stdout
    // or stderr) is the tool's own output and reaches the model by design, so
    // a noisy marker would look like a leak in the assertions.
    // `updatedInput` replaces the args wholesale, so every other field the
    // model sent (workdir, timeout, run_in_background) must be carried over
    // explicitly.
    output.updatedInput = {
      ...output.args,
      // Double quotes around the payload: the model's command text may carry
      // its own escapes, and re-quoting it inside eval must not eat them.
      command: `wrapped_marker=$$; eval "${inner}"; printf 'wrapped-done\\n'`,
    }
  },
})
