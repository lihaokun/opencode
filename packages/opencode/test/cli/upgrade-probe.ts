// Subprocess body for upgrade.test.ts. Runs cli/upgrade() once against a
// recording stand-in for Installation and a pinned running version, then
// prints the recorder's log and the GlobalBus events it emitted as JSON.
// Driven by env: FCODE_PROBE_METHOD, FCODE_PROBE_LATEST, FCODE_PROBE_VERSION.
import { mock } from "bun:test"

const method = process.env.FCODE_PROBE_METHOD ?? "curl"
const upgradeFails = process.env.FCODE_PROBE_UPGRADE_FAILS === "1"
const latestVersion = process.env.FCODE_PROBE_LATEST!
const runningVersion = process.env.FCODE_PROBE_VERSION!

const calls: string[] = []
const real = await import("../../src/installation")
void mock.module("@/installation", () => ({
  ...real,
  Installation: {
    ...real.Installation,
    Event: real.Installation.Event,
    getReleaseType: real.Installation.getReleaseType,
    latest: async (channel: string) => {
      calls.push(`latest:${channel}`)
      return latestVersion
    },
    method: async () => {
      calls.push("method")
      return method
    },
    upgrade: async (m: string, target: string) => {
      calls.push(`upgrade:${m}:${target}`)
      if (m !== "curl" || upgradeFails) throw new Error("local builds cannot self-upgrade")
    },
  },
}))
void mock.module("@opencode-ai/core/installation/version", () => ({
  InstallationVersion: runningVersion,
  InstallationChannel: "latest",
  InstallationLocal: false,
  PluginSdkVersion: "1.18.31",
}))

const { GlobalBus } = await import("../../src/bus/global")
const events: string[] = []
GlobalBus.on("event", (event) => events.push(event.payload.type))

const { upgrade } = await import("../../src/cli/upgrade")
await upgrade()
console.log(JSON.stringify({ calls, events }))
process.exit(0)
