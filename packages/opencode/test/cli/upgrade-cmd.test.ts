// cli/cmd/upgrade.ts's handler is a plain async function over module-level
// Installation exports; exercised in a subprocess with mock.module swapping
// Installation for a recorder. Review round 2 (P2-3): a failed `latest()`
// lookup used to escape the yargs handler as an uncaught error ("Unexpected
// error" + stack), and a running version NEWER than latest was reported as
// "already installed".
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const packageRoot = path.join(import.meta.dirname, "..", "..")
const script = path.join(packageRoot, "test", "cli", "upgrade-cmd-probe.ts")

async function run(options: { latestFails?: boolean; latest?: string; version?: string; target?: string }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-upgrade-cmd-probe-"))
  const child = Bun.spawn({
    cmd: ["bun", script],
    cwd: packageRoot,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_STATE_HOME: path.join(home, "state"),
      FCODE_PROBE_LATEST_FAILS: options.latestFails ? "1" : "",
      FCODE_PROBE_LATEST: options.latest ?? "1.18.31-fmv9",
      FCODE_PROBE_VERSION: options.version ?? "1.18.31-fmv8",
      FCODE_PROBE_TARGET: options.target,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  fs.rmSync(home, { recursive: true, force: true })
  if (code !== 0) throw new Error(`probe exited ${code}\n${stdout}\n${stderr}`)
  // prompts writes its UI to stdout too; the probe's record is the last
  // non-empty line (the outro leaves trailing blank lines).
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const parsed: unknown = JSON.parse(lines.at(-1) ?? "")
  if (typeof parsed !== "object" || parsed === null || !("calls" in parsed) || !("uncaught" in parsed)) {
    throw new Error(
      `probe printed an unexpected shape: ${JSON.stringify(stdout).slice(0, 400)} / stderr ${JSON.stringify(stderr).slice(0, 200)}`,
    )
  }
  const { calls, uncaught } = parsed as Record<string, unknown>
  return {
    calls: Array.isArray(calls) ? calls.map(String) : [],
    uncaught: typeof uncaught === "string" ? uncaught : undefined,
    stdout,
    stderr,
  }
}

describe("cli/cmd/upgrade (manual command)", () => {
  test("a failed latest() lookup is reported, not thrown", async () => {
    const result = await run({ latestFails: true })
    expect(result.uncaught).toBeUndefined()
    expect(result.calls).toEqual(["method", "latest:stable"])
    expect(result.stderr + result.stdout).toContain("no beta release found")
    expect(result.stderr + result.stdout).not.toContain("Unexpected error")
  })

  test("a running version newer than latest is not called 'already installed'", async () => {
    // A beta running version looks up the beta channel (the stub answers both).
    const result = await run({ version: "1.18.31-fmv9-beta.1", latest: "1.18.31-fmv8-beta.1" })
    expect(result.uncaught).toBeUndefined()
    expect(result.calls).toEqual(["method", "latest:beta"])
    expect(result.stderr + result.stdout).toContain("newer than the latest release")
    expect(result.stderr + result.stdout).not.toContain("already installed")
  })

  test("a newer latest is installed through the curl method", async () => {
    const result = await run({ version: "1.18.31-fmv8", latest: "1.18.31-fmv9" })
    expect(result.uncaught).toBeUndefined()
    expect(result.calls).toEqual(["method", "latest:stable", "upgrade:curl:1.18.31-fmv9"])
  })

  test("an explicit target is installed as given (downgrade allowed), its v prefix stripped", async () => {
    const result = await run({ version: "1.18.31-fmv9", latest: "1.18.31-fmv9", target: "v1.18.31-fmv2.1" })
    expect(result.uncaught).toBeUndefined()
    expect(result.calls).toEqual(["method", "upgrade:curl:1.18.31-fmv2.1"])
  })

  test("an explicit channel switch succeeds with one outro even when latest would fail", async () => {
    const result = await run({ target: "1.18.31-fmv3-beta.1", latestFails: true })
    expect(result.uncaught).toBeUndefined()
    expect(result.calls).toEqual(["method", "upgrade:curl:1.18.31-fmv3-beta.1"])
    expect((result.stdout + result.stderr).match(/\bDone\b/g)).toHaveLength(1)
  })

  test("rejects a double v without looking up or downloading a release", async () => {
    const result = await run({ target: "vv1.18.31-fmv2.1" })
    expect(result.uncaught).toBeUndefined()
    expect(result.calls).toEqual(["method"])
    expect(result.stdout + result.stderr).toContain("unknown version format: vv1.18.31-fmv2.1")
  })

  test("skips a latest response from another channel", async () => {
    const result = await run({ version: "1.18.31-fmv8", latest: "1.18.31-fmv9-beta.1" })
    expect(result.uncaught).toBeUndefined()
    expect(result.calls).toEqual(["method", "latest:stable"])
    expect(result.stdout + result.stderr).toContain("expected a stable release, received beta")
    expect((result.stdout + result.stderr).match(/\bDone\b/g)).toHaveLength(1)
  })

  test("the exact running version is skipped as already installed", async () => {
    const result = await run({ version: "1.18.31-fmv8", latest: "1.18.31-fmv8" })
    expect(result.uncaught).toBeUndefined()
    expect(result.calls).toEqual(["method", "latest:stable"])
    expect(result.stderr + result.stdout).toContain("already installed")
  })
})
