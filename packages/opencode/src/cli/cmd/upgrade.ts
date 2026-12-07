import type { Argv } from "yargs"
import { UI } from "../ui"
import * as prompts from "@clack/prompts"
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
    prompts.intro("Upgrade")
    const method = await Installation.method().catch((error: unknown) => {
      prompts.log.error(
        `cannot determine the installation method: ${error instanceof Error ? error.message : String(error)}`,
      )
      prompts.outro("Done")
      return undefined
    })
    if (method === undefined) return
    if (method === "unknown") {
      prompts.log.warn("fcode was not installed from a release; self-upgrade is unavailable")
      prompts.outro("Done")
      return
    }

    // Review round 2 (P2-3): a failed lookup used to escape the yargs handler
    // and print as "Unexpected error" with a stack. Report it like the other
    // failures instead.
    const lookup = await Installation.latest(parseVersion(InstallationVersion)?.channel ?? "stable").catch(
      (error: unknown) => {
        prompts.log.error(error instanceof Error ? error.message : String(error))
        prompts.outro("Done")
        return undefined
      },
    )
    const target = args.target ? args.target.replace(/^v/, "") : lookup
    if (target === undefined) return

    const parsed = parseVersion(target)
    if (!parsed) {
      prompts.log.error(`unknown version format: ${target}`)
      prompts.outro("Done")
      return
    }

    // Manual command: an explicit target is the user's instruction — downgrades
    // and cross-channel moves are allowed. Without one, only the exact
    // re-install of the running version is skipped, and only when the running
    // version is parseable: a local build with a fork-looking version string
    // would otherwise compare equal to itself and refuse every upgrade.
    const current = parseVersion(InstallationVersion)
    if (!args.target && current) {
      const order = compareVersion(parsed, current)
      if (order === 0) {
        prompts.log.warn(`fcode upgrade skipped: ${target} is already installed`)
        prompts.outro("Done")
        return
      }
      if (order < 0) {
        prompts.log.warn(`fcode upgrade skipped: ${InstallationVersion} is newer than the latest release ${target}`)
        prompts.outro("Done")
        return
      }
    }

    prompts.log.info(`Installed: ${InstallationVersion}`)
    prompts.log.info(`Upgrading to: ${target}`)
    const spinner = prompts.spinner()
    spinner.start("Upgrading...")
    const err: unknown = await Installation.upgrade(method, target).catch((err) => err)
    if (err) {
      spinner.stop("Upgrade failed", 1)
      prompts.log.error(err instanceof Error ? err.message : String(err))
      prompts.outro("Done")
      return
    }
    spinner.stop("Upgrade complete — restart fcode to run the new version")
    prompts.outro("Done")
  },
}
