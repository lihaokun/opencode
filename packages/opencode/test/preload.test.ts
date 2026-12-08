import { expect, test } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { NpmConfig } from "@opencode-ai/core/npm-config"

// Mirrors packages/core/test/preload.test.ts. The config loader installs
// @opencode-ai/plugin into every config dir that holds a plugin file (#67 gate;
// when #117 was diagnosed there was no gate, so that was every fresh config
// dir — one per test process, one per CLI child); with npm's default audit that
// is 60-90s of main-thread CPU on a cold cache, which is what made the
// CLI-subprocess tests time out at random (#117).
//
// The first two tests see the preload's effect only because nothing else in the
// unit job sets the variable: a job-level NPM_CONFIG_AUDIT made them pass with
// the preload line deleted. The third strips the variable from its child for
// the same reason.

test("disables public npm security audits", () => {
  expect(process.env.NPM_CONFIG_AUDIT).toBe("false")
})

test("npm config resolves audit to false for the installs the config loader runs", async () => {
  const config = await Effect.runPromise(NpmConfig.load(import.meta.dir))
  expect(config.audit).toBe(false)
})

test("the HttpApi exerciser disables the audit without the CI job env", async () => {
  // environment.ts rewrites XDG_* and OPENCODE_DB at module scope, and bun runs
  // every test file of a shard in one process, so it must not be imported here.
  // A child process is the only way to observe it without leaking that state.
  const environment = path.join(import.meta.dir, "server", "httpapi-exercise", "environment.ts")
  // The preload already set the var in this process; strip it so the child can
  // only report "false" if environment.ts sets it itself.
  const env = { ...process.env }
  delete env.NPM_CONFIG_AUDIT
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      "-e",
      `await import(${JSON.stringify(environment)}); console.log("AUDIT=" + process.env.NPM_CONFIG_AUDIT)`,
    ],
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`exerciser environment failed to load (exit ${code}): ${err.slice(0, 500)}`)
  expect(out).toContain("AUDIT=false")
})
