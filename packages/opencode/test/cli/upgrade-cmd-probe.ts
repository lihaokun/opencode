// Subprocess body for upgrade-cmd.test.ts. Runs the manual `fcode upgrade`
// command handler once against a recording stand-in for Installation and a
// pinned running version, then prints the recorder's log, the exit code and
// whether the process surfaced an uncaught error. Driven by env:
// FCODE_PROBE_LATEST_FAILS, FCODE_PROBE_LATEST, FCODE_PROBE_VERSION,
// FCODE_PROBE_TARGET.
import { mock } from "bun:test"

const latestFails = process.env.FCODE_PROBE_LATEST_FAILS === "1"
const latestVersion = process.env.FCODE_PROBE_LATEST!
const runningVersion = process.env.FCODE_PROBE_VERSION!
const target = process.env.FCODE_PROBE_TARGET

const calls: string[] = []
const real = await import("../../src/installation")
const UpgradeFailedError = real.Installation.UpgradeFailedError
void mock.module("@/installation", () => ({
  ...real,
  Installation: {
    ...real.Installation,
    Event: real.Installation.Event,
    getReleaseType: real.Installation.getReleaseType,
    latest: async (channel: string) => {
      calls.push(`latest:${channel}`)
      if (latestFails) throw new UpgradeFailedError({ stderr: "no beta release found" })
      return latestVersion
    },
    method: async () => {
      calls.push("method")
      return "curl" as const
    },
    upgrade: async (m: string, t: string) => {
      calls.push(`upgrade:${m}:${t}`)
    },
  },
}))
void mock.module("@opencode-ai/core/installation/version", () => ({
  InstallationVersion: runningVersion,
  InstallationChannel: "latest",
  InstallationLocal: false,
  PluginSdkVersion: "1.18.31",
}))

let uncaught: string | undefined
process.on("uncaughtException", (error) => {
  uncaught = String(error)
})

const { UpgradeCommand } = await import("../../src/cli/cmd/upgrade")
try {
  await UpgradeCommand.handler({ target })
} catch (error) {
  uncaught = String(error)
}
// prompts' outro leaves a trailing blank line; the record must be the last
// non-empty line the test parses, so write it on its own line after a flush.
process.stdout.write(JSON.stringify({ calls, uncaught: uncaught ?? null }) + "\n")
process.exit(0)
