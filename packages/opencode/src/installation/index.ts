import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { Cause, Exit, Effect, Layer, Schema, Context, Stream } from "effect"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { withTransientReadRetry } from "@/util/effect-http-client"
import { errorMessage } from "@/util/error"
import path from "path"
import fs from "fs/promises"
import { makeRuntime } from "@opencode-ai/core/effect/runtime"
import { InstallationEvent } from "@opencode-ai/schema/installation-event"
import { Archive } from "@/util/archive"
import { Process } from "@/util/process"
import { Flock } from "@opencode-ai/core/util/flock"
import { compareVersion, parseVersion, type ForkVersion } from "./version-compare"

// The fork ships exclusively via GitHub release downloads (fcode-1-visible-rename):
// "curl" marks an install under ~/.fcode/bin or ~/.local/bin. Every package
// manager path was removed — an unknown method (local dev build, npm install
// of the upstream package, etc.) cannot self-upgrade.
export type Method = "curl" | "unknown"

// Fixed hosts. There is deliberately no environment override: the asset and
// its sha256sums.txt come from the same host, so a redirected host defeats
// the checksum entirely (review round 2, P1-9 / D-5). Unit tests inject an
// HttpClient layer instead.
const GITHUB_API = "https://api.github.com"
const GITHUB_DOWNLOAD = "https://github.com"
// A stalled connection must not hang the start-up update check forever. This
// bounds the request (headers); the asset body is bounded separately.
const HTTP_TIMEOUT = "30 seconds"
// No chunk for this long aborts the asset download (a slow link that keeps
// sending is fine; a stalled one is not).
const BODY_IDLE_TIMEOUT = "60 seconds"
// Cross-process upgrade lock; a holder that dies is evicted by Flock's heartbeat.
const LOCK_TIMEOUT_MS = 60_000
// NTFS is case-insensitive but path.resolve is not: two processes launched
// with differently-cased paths to the same install must still contend on one
// lock (independent audit L1). Exported for a platform-independent test.
export function upgradeLockKey(binDir: string) {
  const resolved = path.resolve(binDir)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export type ReleaseType = "patch" | "minor" | "major"

export const Event = InstallationEvent

// Baseline (upstream semver) distance only; the fork generation/ordinal are
// compared by compareVersion. Takes parsed versions so the grammar is checked
// once, by parseVersion — semver.major on the raw string threw on a leading
// zero the parser still accepted (review round 2, P1-10).
export function getReleaseType(current: ForkVersion, latest: ForkVersion): ReleaseType {
  if (latest.baseline.major > current.baseline.major) return "major"
  if (latest.baseline.minor > current.baseline.minor) return "minor"
  return "patch"
}

// Response schemas for the fork's release API. /releases/latest excludes
// pre-releases and drafts, which is exactly the stable channel's semantics.
const GitHubRelease = Schema.Struct({ tag_name: Schema.String })
// `draft` is decoded so a mis-published draft never counts as the newest beta.
const GitHubReleaseList = Schema.Struct({
  tag_name: Schema.String,
  prerelease: Schema.Boolean,
  draft: Schema.Boolean,
})
export class UpgradeFailedError extends Schema.TaggedErrorClass<UpgradeFailedError>()("UpgradeFailedError", {
  stderr: Schema.String,
}) {
  override get message() {
    return this.stderr
  }
}

export interface Interface {
  readonly method: () => Effect.Effect<Method>
  readonly latest: (channel: "stable" | "beta") => Effect.Effect<string, UpgradeFailedError>
  readonly upgrade: (method: Method, target: string) => Effect.Effect<void, UpgradeFailedError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Installation") {}

export const use = serviceUse(Service)

const fail = (message: string) => new UpgradeFailedError({ stderr: message })

// A rejected promise inside Effect.promise is a DEFECT, not a failure: neither
// Effect.ignore nor Effect.mapError sees it. So every fs step below goes
// through one of two doors — `attempt` when a failure must vanish, and
// Effect.tryPromise (rejection → error channel) when it must become an
// UpgradeFailedError. Effect.promise is used only where the rejection is
// already caught inside the callback.
const attempt = (run: () => Promise<unknown>) => Effect.promise(run).pipe(Effect.exit, Effect.asVoid)
// Effect.tryPromise wraps a rejection in UnknownError; the fs error sits on
// `.cause`, and neither `errorMessage` nor `String` unwraps it. Messages
// that are meant to tell the user WHY use this (independent audit R-16).
const reason = (error: unknown) => {
  // Error.cause is `unknown` in lib types; only an Error wrapper is unwrapped.
  const cause = error instanceof Error ? error.cause : undefined
  return errorMessage(cause ?? error)
}

const assetName = () => {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"
  const extension = process.platform === "win32" ? ".zip" : ".tar.gz"
  return `fcode-${platform}-${process.arch}${extension}`
}

const layer: Layer.Layer<Service, never, HttpClient.HttpClient> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const httpOk = HttpClient.filterStatusOk(withTransientReadRetry(http)).pipe(
      HttpClient.transform((effect) => Effect.timeout(effect, HTTP_TIMEOUT)),
    )

    // Streams the body to disk and hashes it on the way — release assets are
    // tens of MB and must not be buffered in memory, and hashing the stream
    // spares a second whole-file read. Every write is awaited: FileSink.write
    // returns a Promise while a write is pending, and discarding it both drops
    // the rejection and the backpressure (review round 2, P1-7). The writer is
    // only ended after the stream succeeded, so a broken stream reports its
    // own cause and never leaves a finalized partial file behind.
    const downloadToFile = Effect.fn("Installation.downloadToFile")(function* (url: string, dest: string) {
      const response = yield* httpOk
        .execute(HttpClientRequest.get(url))
        .pipe(Effect.mapError((error) => fail(`download failed: ${errorMessage(error)}`)))
      const writer = yield* Effect.try({
        try: () => Bun.file(dest).writer(),
        catch: (error) => fail(`cannot open ${dest} for writing: ${errorMessage(error)}`),
      })
      const hasher = new Bun.CryptoHasher("sha256")
      let written = 0
      // The 30s request timeout covers the headers only; the body is a lazy
      // stream, so a server that stalls mid-download would otherwise hold
      // the upgrade lock forever. An idle timeout between chunks kills a
      // stalled transfer without capping a slow-but-progressing one
      // (independent audit L8).
      const pumped = response.stream.pipe(
        // Per pull: a chunk must arrive within the idle timeout, else the
        // stream fails (the download is reported like any other broken
        // stream and the lock is released by the enclosing scope).
        Stream.timeoutOrElse({ duration: BODY_IDLE_TIMEOUT, orElse: () => Stream.fail(new Error("download stalled")) }),
        Stream.mapEffect((chunk: Uint8Array) =>
          Effect.tryPromise({
            try: async () => {
              written += await writer.write(chunk)
              hasher.update(chunk)
            },
            catch: (error) => fail(`cannot write ${dest}: ${errorMessage(error)}`),
          }),
        ),
        Stream.runDrain,
      )
      const drained = yield* Effect.exit(pumped)
      if (Exit.isFailure(drained)) {
        yield* attempt(() => fs.rm(dest, { force: true }))
        return yield* fail(`download failed: ${errorMessage(Cause.squash(drained.cause))}`)
      }
      yield* Effect.tryPromise(async () => {
        await writer.end()
      }).pipe(Effect.mapError(() => fail(`cannot close ${dest}`)))
      if (written === 0) {
        yield* attempt(() => fs.rm(dest, { force: true }))
        return yield* fail("download was empty")
      }
      return { bytes: written, sha256: hasher.digest("hex") }
    })

    const latestStable = Effect.fn("Installation.latestStable")(function* () {
      const response = yield* httpOk.execute(
        HttpClientRequest.get(`${GITHUB_API}/repos/lihaokun/opencode/releases/latest`).pipe(
          HttpClientRequest.acceptJson,
        ),
      )
      const data = yield* HttpClientResponse.schemaBodyJson(GitHubRelease)(response)
      return data.tag_name.replace(/^v/, "")
    })

    const latestBeta = Effect.fn("Installation.latestBeta")(function* () {
      const response = yield* httpOk.execute(
        HttpClientRequest.get(`${GITHUB_API}/repos/lihaokun/opencode/releases?per_page=100`).pipe(
          HttpClientRequest.acceptJson,
        ),
      )
      const data = yield* HttpClientResponse.schemaBodyJson(Schema.Array(GitHubReleaseList))(response)
      // The tag grammar (-beta.<k>) is the gate; the prerelease flag is only an
      // auxiliary signal — the workflow adds --prerelease on later creates, so
      // historical entries may lack it. Drafts are excluded regardless of tag.
      // One page of 100 is enough for this repository's release cadence (9
      // releases today); add a `page=` loop once the total approaches 80, so
      // the newest beta can never fall off the first page (D-9).
      const betas = data
        .filter((release) => !release.draft)
        .map((release) => ({ tag: release.tag_name, parsed: parseVersion(release.tag_name) }))
        .filter(
          (item): item is { tag: string; parsed: NonNullable<ReturnType<typeof parseVersion>> } =>
            item.parsed?.channel === "beta",
        )
      if (betas.length === 0) {
        return yield* fail("no beta release found")
      }
      const max = betas.reduce((acc, item) => (compareVersion(item.parsed, acc.parsed) === 1 ? item : acc))
      return max.tag.replace(/^v/, "")
    })

    const result: Interface = {
      method: Effect.fn("Installation.method")(function* () {
        if (process.execPath.includes(path.join(".fcode", "bin"))) return "curl" as Method
        if (process.execPath.includes(path.join(".local", "bin"))) return "curl" as Method
        return "unknown" as Method
      }),
      latest: Effect.fn("Installation.latest")(function* (channel: "stable" | "beta") {
        return yield* (channel === "stable" ? latestStable() : latestBeta()).pipe(
          Effect.catch((error) =>
            error instanceof UpgradeFailedError
              ? Effect.fail(error)
              : Effect.fail(fail(`cannot read releases: ${errorMessage(error)}`)),
          ),
        )
      }),
      upgrade: Effect.fn("Installation.upgrade")(function* (method: Method, target: string) {
        if (method !== "curl") {
          return yield* fail(
            "local builds cannot self-upgrade; install a release from https://github.com/lihaokun/opencode/releases",
          )
        }
        // Callers may pass the tag with its leading v (the HTTP handler does
        // not strip it); URLs and the staging dir use the bare version.
        target = target.replace(/^v/, "")
        const version = parseVersion(target)
        if (!version) {
          return yield* fail(`unknown version format: ${target}`)
        }
        const binDir = path.dirname(process.execPath)
        const asset = assetName()

        // Two fcode processes can target the same release at once — every TUI
        // window runs the start-up check, and a manual `fcode upgrade` can
        // overlap it. The lock serializes the whole download→replace section
        // per binDir; the private staging directory keeps a killed run's
        // leftovers from being reused (review round 2, P1-6).
        yield* Effect.scoped(
          Effect.gen(function* () {
            // Flock's own timeout surfaces as a Die (a rejected promise inside
            // Effect.promise), so the exit is inspected rather than mapError'd
            // — the same distinction the rest of this module documents.
            const locked = yield* Effect.exit(
              Flock.effect(`upgrade:${upgradeLockKey(binDir)}`, { timeoutMs: LOCK_TIMEOUT_MS }),
            )
            if (Exit.isFailure(locked)) {
              return yield* fail(
                `cannot acquire the upgrade lock (${errorMessage(Cause.squash(locked.cause))}); another upgrade may be in progress`,
              )
            }
            const stagingDir = yield* Effect.tryPromise(() => fs.mkdtemp(path.join(binDir, ".staging-"))).pipe(
              Effect.mapError((error) => fail(`cannot create staging directory in ${binDir}: ${reason(error)}`)),
            )
            // Non-critical: leftovers must never fail an upgrade, so every
            // failure exit is ignored rather than turned into a defect.
            const cleanup = attempt(() => fs.rm(stagingDir, { recursive: true, force: true }))

            yield* Effect.gen(function* () {
              const downloaded = path.join(stagingDir, asset)
              const { sha256 } = yield* downloadToFile(
                `${GITHUB_DOWNLOAD}/lihaokun/opencode/releases/download/v${target}/${asset}`,
                downloaded,
              )

              // Checksum before anything else touches the live binary (I_3).
              const sums = yield* httpOk
                .execute(
                  HttpClientRequest.get(
                    `${GITHUB_DOWNLOAD}/lihaokun/opencode/releases/download/v${target}/sha256sums.txt`,
                  ),
                )
                .pipe(
                  Effect.flatMap((response) => response.text),
                  Effect.mapError((error) => fail(`cannot download sha256sums.txt: ${errorMessage(error)}`)),
                )
              // <64-hex>␣␣<name>, with coreutils' binary-mode `*` marker tolerated
              // and the digest compared case-insensitively (review round 2, P2-3).
              const escaped = asset.replaceAll(".", "\\.")
              const pattern = new RegExp(`^([0-9a-fA-F]{64})\\s+\\*?${escaped}$`)
              const matches = sums.split("\n").filter((entry) => pattern.test(entry.trim()))
              if (matches.length !== 1) {
                return yield* fail(
                  matches.length === 0
                    ? `checksum entry for ${asset} not found in sha256sums.txt`
                    : `ambiguous checksum: ${asset} is listed ${matches.length} times in sha256sums.txt`,
                )
              }
              const [entry] = matches
              const expected = entry?.trim().match(pattern)?.[1]
              if (!expected) {
                return yield* fail(`checksum entry for ${asset} not found in sha256sums.txt`)
              }
              if (sha256 !== expected.toLowerCase()) {
                return yield* fail(`checksum mismatch for ${asset}: expected ${expected}, got ${sha256}`)
              }

              // Extract into staging (same directory tree as binDir => rename never
              // crosses a filesystem, so EXDEV cannot happen).
              const extract = Effect.tryPromise(async () => {
                if (process.platform === "win32") {
                  await Archive.extractZip(downloaded, stagingDir)
                  return
                }
                const result = await Process.run(["tar", "-xzf", downloaded, "-C", stagingDir], { nothrow: true })
                if (result.code !== 0) {
                  // Same shape as extractZip: the tool's own words, not just its exit code.
                  throw new Error(result.stderr.toString().trim() || `tar exited ${result.code}`)
                }
              }).pipe(Effect.mapError((error) => fail(`extraction failed: ${reason(error)}`)))
              yield* extract

              // The asset extracts to exactly one <name>/ directory with bin/ inside.
              // Anything else is a packaging regression: report it rather than
              // guess which directory to install from (review round 2, P2-3).
              const entries = yield* Effect.tryPromise(() => fs.readdir(stagingDir, { withFileTypes: true })).pipe(
                Effect.mapError(() => fail("staging directory unreadable")),
              )
              const dirs = entries.filter((entry) => entry.isDirectory())
              if (dirs.length !== 1) {
                return yield* fail(
                  `extracted release must contain exactly one directory, found ${dirs.length}: ${JSON.stringify(entries.map((entry) => entry.name))}`,
                )
              }
              const binDirStaged = path.join(stagingDir, dirs[0]!.name, "bin")
              const stagedBin = yield* Effect.promise(() => fs.readdir(binDirStaged).catch(() => [] as string[]))
              const executable = process.platform === "win32" ? "fcode.exe" : "fcode"
              const rgExecutable = process.platform === "win32" ? "rg.exe" : "rg"
              if (!stagedBin.includes(executable) || !stagedBin.includes(rgExecutable)) {
                const tree = yield* Effect.promise(() =>
                  fs
                    .readdir(stagingDir, { recursive: true })
                    .catch(() => fs.readdir(stagingDir).catch(() => [] as string[])),
                )
                return yield* fail(
                  `extracted release is missing the ${executable} binary or ${rgExecutable} (staging: ${JSON.stringify(tree)})`,
                )
              }

              // Replace: fcode first (the binary users run), then everything else
              // in bin/ (no whitelist — new bundled executables come along). The
              // archive's package.json is npm platform metadata with no runtime
              // reader; it stays out of binDir (review round 2, D-8).
              const moves: Array<[string, string]> = [
                [path.join(binDirStaged, executable), path.join(binDir, executable)],
                ...stagedBin
                  .filter((name) => name !== executable)
                  .map((name) => [path.join(binDirStaged, name), path.join(binDir, name)] as [string, string]),
              ]

              // Windows cannot overwrite the running exe: park it as .old and drop
              // the new file in. If that drop fails, park is undone so the user is
              // not left without an executable; if even the undo fails, the next
              // upgrade restores .old first (review round 2, P1-8a / D-4). .old is
              // removed only while the live exe exists — a leftover is then a
              // stale copy, never the only binary.
              const parked = path.join(binDir, `${executable}.old`)
              const parkedExists = () =>
                Effect.tryPromise(() => fs.access(parked)).pipe(Effect.exit, Effect.map(Exit.isSuccess))
              const liveExists = () =>
                Effect.tryPromise(() => fs.access(path.join(binDir, executable))).pipe(
                  Effect.exit,
                  Effect.map(Exit.isSuccess),
                )
              let restore: Effect.Effect<boolean> = Effect.succeed(true)
              if (process.platform === "win32") {
                const live = path.join(binDir, executable)
                if (yield* liveExists()) {
                  yield* attempt(() => fs.rm(parked, { force: true }))
                } else if (yield* parkedExists()) {
                  // A previous upgrade parked the exe and could not put the new one
                  // in place: bring the old one back before trying again.
                  yield* attempt(() => fs.rename(parked, live))
                }
                yield* Effect.tryPromise(() => fs.rename(live, parked)).pipe(
                  Effect.mapError(() => fail("cannot park the running executable (is another fcode running?)")),
                )
                restore = Effect.tryPromise(() => fs.rename(parked, live)).pipe(Effect.exit, Effect.map(Exit.isSuccess))
              }
              for (const [from, to] of moves) {
                const replaced = yield* Effect.tryPromise(() => fs.rename(from, to)).pipe(Effect.exit)
                if (Exit.isFailure(replaced)) {
                  const error = Cause.squash(replaced.cause)
                  // Only the main binary was parked; put it back before reporting.
                  // The restore's own failure is appended, not substituted: the
                  // rename error is the primary cause, the kept .old is the remedy.
                  let remedy = ""
                  if (to === path.join(binDir, executable) && process.platform === "win32") {
                    const undone = yield* restore
                    if (!undone) {
                      remedy = `; the previous executable was kept as ${parked} (rename it back to ${executable})`
                    }
                  }
                  return yield* fail(`replacement failed (${reason(error)}); rerun the upgrade${remedy}`)
                }
                // Defensive: the real assets carry 0755 on the binaries, but a packaging
                // regression that dropped the bit would otherwise brick the install.
                if (to === path.join(binDir, executable) || to === path.join(binDir, rgExecutable)) {
                  yield* attempt(() => fs.chmod(to, 0o755))
                }
              }
              return undefined
            }).pipe(Effect.ensuring(cleanup))
          }),
        )
      }),
    }

    return Service.of(result)
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [httpClient] })

const { runPromise } = makeRuntime(Service, AppNodeBuilder.build(node))

export const latest = (...args: Parameters<Interface["latest"]>) => runPromise((s) => s.latest(...args))
export const method = () => runPromise((s) => s.method())
export const upgrade = (...args: Parameters<Interface["upgrade"]>) => runPromise((s) => s.upgrade(...args))

export * as Installation from "."
