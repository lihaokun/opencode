import { Config } from "@/config/config"
import { AppRuntime } from "@/effect/app-runtime"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Installation } from "@/installation"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { GlobalBus } from "@/bus/global"
import { compareVersion, parseVersion } from "@/installation/version-compare"

export async function upgrade() {
  const config = await AppRuntime.runPromise(Config.Service.use((cfg) => cfg.getGlobal()))
  if (config.autoupdate === false || Flag.OPENCODE_DISABLE_AUTOUPDATE) return

  // The channel is decided by the running version alone (no cross-channel
  // config): stable follows stable, beta follows beta. Unparseable versions
  // (local/PR builds) never check.
  const current = parseVersion(InstallationVersion)
  if (!current) return
  const latest = await Installation.latest(current.channel).catch(() => undefined)
  if (!latest) return
  const parsed = parseVersion(latest)
  if (!parsed) return

  // Guard: only a strictly newer release acts (never downgrade, never reinstall).
  if (compareVersion(parsed, current) <= 0) return
  // Channels never cross (I_4): the stable endpoint is expected to exclude
  // pre-releases, but a beta published without --prerelease would surface
  // there — the tag grammar is the authority, not the endpoint (L2).
  if (parsed.channel !== current.channel) return

  const kind = Installation.getReleaseType(current, parsed)

  // Auto-install eligibility (upstream semantics kept): autoupdate is not
  // "notify" and the release is a same-baseline patch. An unset autoupdate
  // installs; a baseline change or "notify" only notifies.
  const notify = () =>
    GlobalBus.emit("event", {
      directory: "global",
      payload: {
        type: Installation.Event.UpdateAvailable.type,
        properties: { version: latest },
      },
    })

  if (config.autoupdate !== "notify" && kind === "patch") {
    const method = await Installation.method().catch(() => undefined)
    // Only a release install can replace itself; anything else (local build,
    // npm, ...) gets the notification so the user still learns about it.
    if (method === "curl") {
      const done = await Installation.upgrade(method, latest)
        .then(() => true)
        .catch(() => false)
      if (done) {
        GlobalBus.emit("event", {
          directory: "global",
          payload: {
            type: Installation.Event.Updated.type,
            properties: { version: latest },
          },
        })
      }
      return
    }
  }

  notify()
}
