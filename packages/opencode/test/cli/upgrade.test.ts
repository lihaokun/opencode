// cli/upgrade.ts is a plain async function over module-level Installation
// exports and AppRuntime (the full service graph), so it is exercised in a
// subprocess: mock.module swaps Installation for a recorder, the running
// version is pinned through the core module, and the global autoupdate
// setting comes from a real config file under an isolated XDG_CONFIG_HOME.
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const packageRoot = path.join(import.meta.dirname, "..", "..")
const script = path.join(packageRoot, "test", "cli", "upgrade-probe.ts")

async function run(options: {
  autoupdate?: boolean | "notify"
  method: "curl" | "unknown"
  latest?: string
  version?: string
  upgradeFails?: boolean
}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-upgrade-probe-"))
  const configDir = path.join(home, "config")
  fs.mkdirSync(path.join(configDir, "fcode"), { recursive: true })
  if (options.autoupdate !== undefined) {
    fs.writeFileSync(path.join(configDir, "fcode", "opencode.json"), JSON.stringify({ autoupdate: options.autoupdate }))
  }
  const child = Bun.spawn({
    cmd: ["bun", script],
    cwd: packageRoot,
    env: {
      ...process.env,
      OPENCODE_DISABLE_AUTOUPDATE: undefined,
      FCODE_DISABLE_AUTOUPDATE: undefined,
      XDG_CONFIG_HOME: configDir,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_STATE_HOME: path.join(home, "state"),
      FCODE_PROBE_METHOD: options.method,
      FCODE_PROBE_LATEST: options.latest ?? "1.18.31-fmv9",
      FCODE_PROBE_VERSION: options.version ?? "1.18.31-fmv8",
      FCODE_PROBE_UPGRADE_FAILS: options.upgradeFails ? "1" : "",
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
  const parsed: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "")
  if (typeof parsed !== "object" || parsed === null || !("calls" in parsed) || !("events" in parsed)) {
    throw new Error(`probe printed an unexpected shape: ${stdout}`)
  }
  const { calls, events } = parsed as Record<string, unknown>
  if (!Array.isArray(calls) || !Array.isArray(events)) throw new Error(`probe printed non-arrays: ${stdout}`)
  return { calls: calls.map(String), events: events.map(String) }
}

describe("cli/upgrade (auto path)", () => {
  // Review P1-6 (D2): autoupdate is optional; unset must keep the upstream
  // default of installing a same-baseline patch, not degrade to notify-only.
  test("installs a patch when autoupdate is unset", async () => {
    const result = await run({ method: "curl" })
    expect(result.calls).toEqual(["latest:stable", "method", "upgrade:curl:1.18.31-fmv9"])
    expect(result.events).toEqual(["installation.updated"])
  })

  test("installs a patch when autoupdate is true", async () => {
    const result = await run({ autoupdate: true, method: "curl" })
    expect(result.calls).toEqual(["latest:stable", "method", "upgrade:curl:1.18.31-fmv9"])
    expect(result.events).toEqual(["installation.updated"])
  })

  test("only notifies when autoupdate is notify", async () => {
    const result = await run({ autoupdate: "notify", method: "curl" })
    expect(result.calls).toEqual(["latest:stable"])
    expect(result.events).toEqual(["installation.update-available"])
  })

  test("does nothing when autoupdate is false", async () => {
    const result = await run({ autoupdate: false, method: "curl" })
    expect(result.calls).toEqual([])
    expect(result.events).toEqual([])
  })

  // Review P2-6b: "unknown" is truthy, so the old `if (!method) return` let it
  // through to upgrade(), which fails and is swallowed — the user learned
  // nothing. A non-curl install must get the notification instead.
  test("notifies instead of silently swallowing an unknown install method", async () => {
    const result = await run({ autoupdate: true, method: "unknown" })
    expect(result.calls).toEqual(["latest:stable", "method"])
    expect(result.events).toEqual(["installation.update-available"])
  })

  // The auto path stays silent on failure by design (the next run retries),
  // but it must not claim success either.
  test("emits no event when the upgrade itself fails", async () => {
    const result = await run({ method: "curl", upgradeFails: true })
    expect(result.calls).toEqual(["latest:stable", "method", "upgrade:curl:1.18.31-fmv9"])
    expect(result.events).toEqual([])
  })

  test("never downgrades", async () => {
    const result = await run({ method: "curl", latest: "1.18.31-fmv7" })
    expect(result.calls).toEqual(["latest:stable"])
    expect(result.events).toEqual([])
  })

  test("only notifies on a baseline minor change", async () => {
    const result = await run({ method: "curl", latest: "1.19.0-fmv1" })
    expect(result.calls).toEqual(["latest:stable"])
    expect(result.events).toEqual(["installation.update-available"])
  })

  // Review P2-3 (auto side): a local build that reports a parseable fork
  // version must still not be re-installed over itself.
  test("does nothing when the latest equals the running version", async () => {
    const result = await run({ method: "curl", latest: "1.18.31-fmv8" })
    expect(result.calls).toEqual(["latest:stable"])
    expect(result.events).toEqual([])
  })

  // Independent audit L2: the stable endpoint is expected to exclude
  // pre-releases, but a beta published without --prerelease would surface
  // there. The tag grammar is the authority: a stable install never crosses
  // onto a beta, and a beta install never drops onto a stable release.
  test("never crosses channels: a stable install ignores a beta on the stable endpoint", async () => {
    const result = await run({ method: "curl", latest: "1.18.31-fmv9-beta.1" })
    expect(result.calls).toEqual(["latest:stable"])
    expect(result.events).toEqual([])
  })

  test("never crosses channels: a beta install ignores a stable release", async () => {
    const result = await run({ method: "curl", version: "1.18.31-fmv9-beta.1", latest: "1.18.31-fmv9" })
    expect(result.calls).toEqual(["latest:beta"])
    expect(result.events).toEqual([])
  })
})
