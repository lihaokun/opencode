import type { Argv } from "yargs"
import { UI } from "../ui"
import { intro, log, outro, spinner } from "@clack/prompts"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { Installation } from "../../installation"
import { compareVersion, parseVersion } from "../../installation/version-compare"

export const UpgradeCommand = {
  command: "upgrade [target]",
  describe: "upgrade fcode to the latest or a specific release",
  builder: (yargs: Argv) => {
    return yargs.positional("target", {
      describe: "version to upgrade to, for ex '1.18.31-fmv2.1' or 'v1.18.31-fmv2.1'",
      type: "string",
    })
  },
  handler: async (args: { target?: string }) => {
    UI.empty()
    UI.println(UI.logo("  "))
    UI.empty()
    intro("Upgrade")
    const method = await Installation.method().catch((error: unknown) => {
      log.error(`cannot determine the installation method: ${error instanceof Error ? error.message : String(error)}`)
      outro("Done")
      return undefined
    })
    if (method === undefined) return
    if (method === "unknown") {
      log.warn("fcode was not installed from a release; self-upgrade is unavailable")
      outro("Done")
      return
    }

    const current = parseVersion(InstallationVersion)
    const raw =
      args.target ??
      (await Installation.latest(current?.channel ?? "stable").catch((error: unknown) => {
        log.error(error instanceof Error ? error.message : String(error))
        outro("Done")
        return undefined
      }))
    if (raw === undefined) return

    const parsed = parseVersion(raw)
    if (!parsed) {
      log.error(`unknown version format: ${raw}`)
      outro("Done")
      return
    }

    // Only an explicit target authorizes a downgrade or a channel change.
    const target = raw.replace(/^v/, "")
    if (!args.target && current) {
      if (parsed.channel !== current.channel) {
        log.warn(`fcode upgrade skipped: expected a ${current.channel} release, received ${parsed.channel} (${target})`)
        outro("Done")
        return
      }
      const order = compareVersion(parsed, current)
      if (order === 0) {
        log.warn(`fcode upgrade skipped: ${target} is already installed`)
        outro("Done")
        return
      }
      if (order < 0) {
        log.warn(`fcode upgrade skipped: ${InstallationVersion} is newer than the latest release ${target}`)
        outro("Done")
        return
      }
    }

    log.info(`Installed: ${InstallationVersion}`)
    log.info(`Upgrading to: ${target}`)
    const progress = spinner()
    progress.start("Upgrading...")
    const err: unknown = await Installation.upgrade(method, target).catch((err) => err)
    if (err) {
      progress.stop("Upgrade failed", 1)
      log.error(err instanceof Error ? err.message : String(err))
      outro("Done")
      return
    }
    progress.stop("Upgrade complete — restart fcode to run the new version")
    outro("Done")
  },
}
