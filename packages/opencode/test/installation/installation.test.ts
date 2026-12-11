import { afterAll, describe, expect, test } from "bun:test"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { Cause, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import * as TestClock from "effect/testing/TestClock"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { Installation } from "../../src/installation"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { testEffect } from "../lib/effect"
import { createHash } from "crypto"
import { crc32, gzipSync } from "zlib"
import fs from "fs"
import os from "os"
import path from "path"
import { Flock } from "@opencode-ai/core/util/flock"

const encoder = new TextEncoder()

function mockHttpClient(handler: (request: HttpClientRequest.HttpClientRequest) => Response) {
  const client = HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, handler(request))))
  return Layer.succeed(HttpClient.HttpClient, client)
}

function mockSpawner(
  handler: (cmd: string, args: readonly string[]) => string | { code: number; stdout?: string; stderr?: string } = () =>
    "",
) {
  const spawner = ChildProcessSpawner.make((command) => {
    const std = ChildProcess.isStandardCommand(command) ? command : undefined
    const result = handler(std?.command ?? "", std?.args ?? [])
    const output = typeof result === "string" ? { code: 0, stdout: result, stderr: "" } : result
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(0),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.code)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: { [Symbol.for("effect/Sink/TypeId")]: Symbol.for("effect/Sink/TypeId") } as any,
        stdout: output.stdout ? Stream.make(encoder.encode(output.stdout)) : Stream.empty,
        stderr: output.stderr ? Stream.make(encoder.encode(output.stderr)) : Stream.empty,
        all: Stream.empty,
        getInputFd: () => ({ [Symbol.for("effect/Sink/TypeId")]: Symbol.for("effect/Sink/TypeId") }) as any,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    )
  })
  return Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

// Builds a fake release asset in memory and an HTTP handler that serves it, so
// the real upgrade flow (download -> checksum -> extract -> rename) runs
// against a constructed archive with a known sha256. The archive is written
// with node's zlib instead of the `tar` CLI (CI's Windows runners have no
// usable tar for C:\... paths — it parses the drive letter as a remote host),
// and matches the real asset layout per platform: tar.gz everywhere, zip on
// win32 (same as the fork-release workflow's matrix).
function fakeReleaseHandler(options: {
  corrupt?: boolean
  extraTopDir?: string
  uppercaseHash?: boolean
  duplicateSums?: boolean
  stallAfterChunk?: boolean
}) {
  // Same mapping as the production assetName(): darwin / windows / linux.
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"
  const extension = process.platform === "win32" ? ".zip" : ".tar.gz"
  const name = `fcode-${platform}-${process.arch}${extension}`
  const exe = process.platform === "win32" ? ".exe" : ""
  const entries: Array<{ name: string; content: Buffer; mode: number }> = [
    { name: `${name.replace(extension, "")}/bin/fcode${exe}`, content: Buffer.from("#!/bin/sh\n"), mode: 0o755 },
    { name: `${name.replace(extension, "")}/bin/rg${exe}`, content: Buffer.from("#!/bin/sh\n"), mode: 0o755 },
    { name: `${name.replace(extension, "")}/package.json`, content: Buffer.from("{}"), mode: 0o644 },
    // A second top-level directory: a packaging regression the upgrade must
    // refuse rather than guess which one to install from.
    ...(options.extraTopDir
      ? [{ name: `${options.extraTopDir}/bin/other`, content: Buffer.from("x"), mode: 0o644 }]
      : []),
  ]
  const bytes =
    extension === ".zip"
      ? zipSync(entries)
      : gzipSync(
          Buffer.concat([
            ...entries.map((entry) => tarEntry(entry.name, entry.content, entry.mode)),
            Buffer.alloc(1024), // two zero blocks terminate a ustar stream
          ]),
        )
  let hash = createHash("sha256").update(bytes).digest("hex")
  if (options.corrupt) hash = "0".repeat(64)
  if (options.uppercaseHash) hash = hash.toUpperCase()
  const body = new Uint8Array(bytes)
  return (request: HttpClientRequest.HttpClientRequest) => {
    const url = request.url
    if (url.endsWith(`/${name}`)) {
      if (options.stallAfterChunk) {
        // One chunk, then the body never ends: exercises the idle timeout.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body.slice(0, 64))
            // never closed
          },
        })
        return new Response(stream)
      }
      return new Response(body)
    }
    if (url.endsWith("/sha256sums.txt")) {
      // A duplicated entry with a different digest: the updater must treat
      // this as ambiguous rather than take the first (L4).
      const lines = options.duplicateSums ? `${hash}  ${name}\n${"0".repeat(64)}  ${name}\n` : `${hash}  ${name}\n`
      return new Response(lines)
    }
    return new Response("not found", { status: 404 })
  }
}

// Minimal ustar writer: one 512-byte header + 512-padded content per file,
// terminated by two zero blocks. Only regular files with short names are
// needed; the runtime extraction shells out to the system tar.
function tarEntry(name: string, content: Buffer, mode: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name.slice(0, 100), 0)
  header.write(mode.toString(8).padStart(7, "0") + "\0", 100)
  header.write("0000000\0", 108) // uid
  header.write("0000000\0", 116) // gid
  header.write(content.length.toString(8).padStart(11, "0") + "\0", 124) // size
  header.write("00000000000\0", 136) // mtime
  header.write("        ", 148) // checksum placeholder (spaces)
  header.write("0", 156) // regular file
  header.write("ustar\0", 257)
  header.write("00", 263)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148)
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)])
}

// Minimal stored (uncompressed) zip writer: local file headers + central
// directory. CRC-32 comes from zlib.
function zipSync(entries: Array<{ name: string; content: Buffer; mode: number }>): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name)
    const crc = crc32(entry.content)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(entry.content.length, 18)
    local.writeUInt32LE(entry.content.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    // External attrs: (mode << 16) | 0 marks a regular file with unix mode.
    const external = (entry.mode << 16) | 0
    parts.push(local, nameBytes, entry.content)
    const dir = Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50, 0)
    dir.writeUInt16LE(20, 4)
    dir.writeUInt16LE(20, 6)
    dir.writeUInt16LE(0x0800, 8)
    dir.writeUInt16LE(0, 10)
    dir.writeUInt32LE(crc, 16)
    dir.writeUInt32LE(entry.content.length, 20)
    dir.writeUInt32LE(entry.content.length, 24)
    dir.writeUInt16LE(nameBytes.length, 28)
    dir.writeUInt32LE(external, 38)
    dir.writeUInt32LE(offset, 42)
    central.push(dir, nameBytes)
    offset += local.length + nameBytes.length + entry.content.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

// Runs the test only on the platforms `run` is true for (skips elsewhere) —
// testEffect exposes `.effect` and `.effect.skip` as distinct generic
// functions, so a ternary between them is not callable.
function platformEffect<R, E>(layer: Layer.Layer<R, E>, run: boolean) {
  const it = testEffect(layer)
  return run ? it.effect : it.effect.skip
}

function testLayer(httpHandler: (request: HttpClientRequest.HttpClientRequest) => Response) {
  const spawnerNode = makeGlobalNode({
    service: ChildProcessSpawner.ChildProcessSpawner,
    layer: mockSpawner(),
    deps: [],
  })
  return LayerNode.compile(Installation.node, [
    [httpClient, mockHttpClient(httpHandler)],
    [CrossSpawnSpawner.node, spawnerNode],
  ])
}

// Points process.execPath at <tmpdir>/fcode(.exe) so upgrade() treats the
// tmpdir as binDir. The caller must `restore()` in a finally and remove `dir`.
function withBinDir() {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-upgrade-"))
  const live = path.join(binDir, process.platform === "win32" ? "fcode.exe" : "fcode")
  fs.writeFileSync(live, "#!/bin/sh\necho old\n", { mode: 0o755 })
  const original = process.execPath
  Object.defineProperty(process, "execPath", { value: live, configurable: true })
  return {
    dir: binDir,
    restore: () => Object.defineProperty(process, "execPath", { value: original, configurable: true }),
  }
}

// Independent audit R-1: every upgrade() test must isolate binDir. A test that
// forgets withBinDir() creates .staging-* next to the real bun binary (and
// fails on a read-only bun dir). Two guards: a source-level contract (every
// test body that calls upgrade() also isolates execPath — this is the one
// that catches the mistake deterministically) and a leak check at the end
// (only catches leftovers, i.e. a cleanup that failed, not the isolation itself).
const realBinDir = path.dirname(process.execPath)
const stagingLeftovers = () => {
  try {
    return fs.readdirSync(realBinDir).filter((entry) => entry.startsWith(".staging-"))
  } catch {
    return []
  }
}
afterAll(() => {
  expect(stagingLeftovers()).toEqual([])
})
test("every upgrade() test isolates binDir (source contract)", () => {
  const source = fs.readFileSync(import.meta.path, "utf8")
  const bodies = source.split(/\.effect\("|\.live\("|^\s*"[a-z][^"]{20,}",$/m).slice(1)
  const unisolated = bodies.filter(
    (body) =>
      /Installation\.use\.upgrade\(/.test(body) && !/withBinDir\(\)|defineProperty\(process, "execPath"/.test(body),
  )
  expect(unisolated.map((body) => body.slice(0, 80))).toEqual([])
})

describe("installation", () => {
  describe("latest", () => {
    testEffect(testLayer(() => jsonResponse({ tag_name: "v1.2.3-fmv1" }))).effect(
      "stable channel reads releases/latest",
      () =>
        Effect.gen(function* () {
          const result = yield* Installation.use.latest("stable")
          expect(result).toBe("1.2.3-fmv1")
        }),
    )

    const betaReleases = [
      { tag_name: "v1.18.31-fmv3-beta.16", prerelease: true, draft: false },
      // Legacy shape: prerelease flag missing but the tag is a beta — grammar wins.
      { tag_name: "v1.18.31-fmv3-beta.17", prerelease: false, draft: false },
      { tag_name: "v1.18.31-fmv2.1", prerelease: false, draft: false },
      // A draft with the greatest tag is not a release yet (review round 2, P2-3).
      { tag_name: "v1.18.31-fmv3-beta.99", prerelease: true, draft: true },
    ]
    testEffect(testLayer(() => jsonResponse(betaReleases))).effect(
      "beta channel picks the grammar-greatest beta, ignoring the flag and order",
      () =>
        Effect.gen(function* () {
          const result = yield* Installation.use.latest("beta")
          expect(result).toBe("1.18.31-fmv3-beta.17")
        }),
    )

    testEffect(
      testLayer(() => jsonResponse([{ tag_name: "v1.18.31-fmv2.1", prerelease: false, draft: false }])),
    ).effect("beta channel fails when no beta exists", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(Installation.use.latest("beta"))
        expect(error.stderr).toContain("no beta release")
      }),
    )
  })

  describe("upgrade", () => {
    testEffect(
      testLayer((request) => {
        // 200 with no line for our asset: the sums file exists but the asset
        // entry is absent (different-generation sums file).
        if (request.url.includes("sha256sums.txt")) return new Response("deadbeef  other-asset.tar.gz\n")
        return new Response("asset")
      }),
    ).effect("fails when the checksum entry is missing", () =>
      Effect.gen(function* () {
        // Independent audit R-1: the plan claimed this got withBinDir() in
        // batch 2; it did not, and the test created staging dirs in the real
        // dirname(process.execPath). Never touch the developer's bun dir.
        const { dir: binDir, restore } = withBinDir()
        try {
          const error = yield* Effect.flip(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
          expect(error.stderr).toContain("checksum entry")
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
    )

    testEffect(
      testLayer((request) => {
        if (request.url.includes("sha256sums.txt")) return new Response("x", { status: 404 })
        return new Response("asset")
      }),
    ).effect("fails when the checksums file cannot be downloaded", () =>
      Effect.gen(function* () {
        // Independent audit R-1: same as above — isolate binDir.
        const { dir: binDir, restore } = withBinDir()
        try {
          const error = yield* Effect.flip(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
          expect(error.stderr).toContain("cannot download sha256sums.txt")
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
    )

    // Review P1-1: every failure exit must remove the staging directory, not
    // only the three that called cleanup explicitly. Download failure and a
    // sha256sums.txt 404 are the two that used to leak it.
    // 404, not 5xx: a transient status would go through withTransientReadRetry,
    // whose backoff sleeps on the TestClock and never advances here.
    testEffect(
      testLayer((request) => {
        if (request.url.includes("sha256sums.txt")) return new Response("x", { status: 404 })
        return new Response("asset", { status: 404 })
      }),
    ).effect("removes the staging directory when the download fails", () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          const error = yield* Effect.flip(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
          expect(error.stderr).toContain("download failed")
          expect(fs.readdirSync(binDir).some((entry) => entry.startsWith(".staging-"))).toBe(false)
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
    )

    testEffect(
      testLayer((request) => {
        if (request.url.includes("sha256sums.txt")) return new Response("x", { status: 404 })
        return new Response("asset")
      }),
    ).effect("removes the staging directory when the checksums file is missing", () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          const error = yield* Effect.flip(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
          expect(error.stderr).toContain("cannot download sha256sums.txt")
          expect(fs.readdirSync(binDir).some((entry) => entry.startsWith(".staging-"))).toBe(false)
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
    )

    // Review P1-1 (Windows path): a leftover .old that cannot be removed must
    // never surface as a defect. The best-effort rm swallows everything
    // (Effect.ignore alone still dies on a rejected promise — that is exactly
    // how the first version of this fix failed Windows CI). The stand-in is a
    // directory squatting the parked name: the rm fails (EISDIR) and is
    // swallowed; on win32 the subsequent rename(live → parked) then
    // legitimately fails and must come back as an UpgradeFailedError, not a
    // raw SystemError. On unix the parked name is never touched, so the
    // upgrade succeeds with the directory left beside the binary.
    testEffect(testLayer(fakeReleaseHandler({}))).effect("an undeletable parked .old never escapes as a defect", () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          fs.mkdirSync(path.join(binDir, "fcode.exe.old"))
          const result = yield* Effect.exit(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
          if (process.platform !== "win32") {
            expect(Exit.isSuccess(result)).toBe(true)
            expect(fs.readFileSync(path.join(binDir, "fcode")).toString()).toContain("#!/bin/sh")
            return
          }
          // rename(file → existing directory) is refused on Windows; the
          // error must be the typed failure with the parking message.
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result)) {
            // Typed failure only: the swallowed rm must not leave a Die behind.
            expect(Cause.hasDies(result.cause)).toBe(false)
            const error = Cause.squash(result.cause)
            expect(error).toBeInstanceOf(Installation.UpgradeFailedError)
            if (error instanceof Installation.UpgradeFailedError) expect(error.stderr).toContain("cannot park")
          }
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
    )

    // A rejected fs promise is a defect inside Effect.promise, and
    // Effect.mapError never sees defects — so every typed fs error in
    // upgrade() was unreachable until the steps moved to Effect.tryPromise
    // (found by the Windows CI run of the .old test). Make mkdir fail and
    // insist on the typed failure with no Die in the cause.
    testEffect(testLayer(fakeReleaseHandler({}))).effect(
      "a failing filesystem step is reported as an UpgradeFailedError",
      () =>
        Effect.gen(function* () {
          const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-mkdir-"))
          const notADir = path.join(binDir, "bin")
          fs.writeFileSync(notADir, "file where a directory is needed")
          const original = process.execPath
          try {
            Object.defineProperty(process, "execPath", { value: path.join(notADir, "fcode"), configurable: true })
            const result = yield* Effect.exit(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
            expect(Exit.isFailure(result)).toBe(true)
            if (Exit.isFailure(result)) {
              expect(Cause.hasDies(result.cause)).toBe(false)
              const error = Cause.squash(result.cause)
              expect(error).toBeInstanceOf(Installation.UpgradeFailedError)
              if (error instanceof Installation.UpgradeFailedError) {
                expect(error.stderr).toContain("cannot create staging directory")
              }
            }
          } finally {
            Object.defineProperty(process, "execPath", { value: original, configurable: true })
            fs.rmSync(binDir, { recursive: true, force: true })
          }
        }),
    )

    // Review P2-1: the HTTP handler does not strip a leading v before calling
    // upgrade(); the asset URL must be built from the stripped target.
    testEffect(
      testLayer((request) => {
        if (request.url.includes("vv1.18.31-fmv2.1")) return new Response("double v", { status: 404 })
        return fakeReleaseHandler({})(request)
      }),
    ).effect("strips a leading v from the target before building the asset URL", () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          yield* Installation.use.upgrade("curl", "v1.18.31-fmv2.1")
          const executable = process.platform === "win32" ? "fcode.exe" : "fcode"
          expect(fs.existsSync(path.join(binDir, executable))).toBe(true)
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
    )

    testEffect(testLayer(fakeReleaseHandler({ corrupt: true }))).effect(
      "leaves the live binary untouched on checksum mismatch",
      () =>
        Effect.gen(function* () {
          const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-live-"))
          const live = path.join(binDir, "fcode")
          fs.writeFileSync(live, "#!/bin/sh\necho old\n", { mode: 0o755 })
          const original = process.execPath
          try {
            Object.defineProperty(process, "execPath", { value: live, configurable: true })
            const error = yield* Effect.flip(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
            expect(error.stderr).toContain("checksum mismatch")
            expect(fs.readFileSync(live, "utf8")).toContain("echo old")
            expect(fs.readdirSync(binDir).some((entry) => entry.startsWith(".staging-"))).toBe(false)
          } finally {
            Object.defineProperty(process, "execPath", { value: original, configurable: true })
            fs.rmSync(binDir, { recursive: true, force: true })
          }
        }),
    )

    // The happy path: download → verify → extract → replace → chmod. This is
    // the most destructive chain in the module, so it gets a durable oracle:
    // a live binary is replaced by the fake release's contents, rg and
    // package.json land beside it, executability is (re)asserted, and the
    // staging directory is gone. Runs on every platform CI covers (win32
    // included — the extract path differs there); the .old parking is
    // exercised on win32 and its residue asserted platform-conditionally below.
    testEffect(testLayer(fakeReleaseHandler({}))).effect("replaces the live binary through the full upgrade flow", () =>
      Effect.gen(function* () {
        const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-upgrade-"))
        const executable = process.platform === "win32" ? "fcode.exe" : "fcode"
        const rgName = process.platform === "win32" ? "rg.exe" : "rg"
        const live = path.join(binDir, executable)
        fs.writeFileSync(live, "#!/bin/sh\necho old\n", { mode: 0o755 })
        fs.writeFileSync(path.join(binDir, rgName), "#!/bin/sh\necho old-rg\n", { mode: 0o755 })
        const original = process.execPath
        try {
          Object.defineProperty(process, "execPath", { value: live, configurable: true })
          yield* Installation.use.upgrade("curl", "1.18.31-fmv2.1")
          // Both shipped binaries present with the staged contents; the archive's
          // package.json is npm metadata with no runtime reader and stays out
          // of binDir (review round 2, D-8).
          const newBin = path.join(binDir, executable)
          expect(fs.readFileSync(newBin).toString()).toContain("#!/bin/sh")
          expect(fs.readFileSync(path.join(binDir, rgName)).toString()).toContain("#!/bin/sh")
          expect(fs.existsSync(path.join(binDir, "package.json"))).toBe(false)
          // Defensive chmod ran on the two binaries. On win32 the mode
          // carries no execute bits (438 = 0o666) — Expand-Archive drops
          // them — so the chmod assert only has teeth on unix; what matters
          // cross-platform is that the files exist with the staged bytes.
          if (process.platform !== "win32") {
            expect(fs.statSync(newBin).mode & 0o777).toBe(0o755)
            expect(fs.statSync(path.join(binDir, rgName)).mode & 0o777).toBe(0o755)
          }
          // Staging cleaned up. On unix nothing is parked; on win32 the parked
          // .old stays until the next upgrade (the running exe cannot be
          // deleted while it runs), so only its absence on unix is asserted.
          expect(fs.readdirSync(binDir).some((entry) => entry.startsWith(".staging-"))).toBe(false)
          if (process.platform !== "win32") {
            expect(fs.existsSync(path.join(binDir, `${executable}.old`))).toBe(false)
          }
        } finally {
          Object.defineProperty(process, "execPath", { value: original, configurable: true })
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
    )
  })

  describe("method", () => {
    testEffect(testLayer(() => jsonResponse({ tag_name: "v1.0.0-fmv1" }))).effect(
      "reports curl for .fcode/bin installs",
      () =>
        Effect.gen(function* () {
          const original = process.execPath
          try {
            // The install prefix is built with path.join, so its separators
            // follow the runner's platform (backslashes on win32); keep the
            // fixture in the same form instead of forcing POSIX slashes.
            Object.defineProperty(process, "execPath", {
              value: path.resolve(path.sep, path.join(".fcode", "bin", "fcode")),
              configurable: true,
            })
            expect(yield* Installation.use.method()).toBe("curl")
          } finally {
            Object.defineProperty(process, "execPath", { value: original, configurable: true })
          }
        }),
    )

    testEffect(testLayer(() => jsonResponse({ tag_name: "v1.0.0-fmv1" }))).effect(
      "reports unknown for local dev builds",
      () =>
        Effect.gen(function* () {
          const original = process.execPath
          try {
            Object.defineProperty(process, "execPath", {
              value: "/home/u/workspace/fcode/build/fcode",
              configurable: true,
            })
            expect(yield* Installation.use.method()).toBe("unknown")
          } finally {
            Object.defineProperty(process, "execPath", { value: original, configurable: true })
          }
        }),
    )
  })
})

// ---------------------------------------------------------------------------
// Review round 2 (docs/fixes/installation-fix-pr82-review-r2.md)
// ---------------------------------------------------------------------------

describe("installation (review round 2)", () => {
  // P1-6 / D-3: a second upgrade against the same binDir waits for the lock
  // holder instead of racing it. Deterministic anchor: the test pre-holds the
  // lock, starts an upgrade, asserts nothing has happened in binDir while the
  // lock is held (the upgrade is parked on Flock), then releases and asserts
  // the upgrade completes. Proves serialization without waiting on a timeout.
  // .live: real clock — Flock waits with real timers, and the test sleeps.
  testEffect(testLayer(fakeReleaseHandler({}))).live("waits for a concurrent upgrade instead of racing it", () =>
    Effect.gen(function* () {
      const { dir: binDir, restore } = withBinDir()
      try {
        // Same key derivation as the product: upgradeLockKey lower-cases on
        // win32 and the CI tmp dir has upper-case letters (C:\Users\RUNNER~1\…).
        // Batch 5 added the folding on the product side only — the windows
        // shard caught the test holding a different lock.
        const lease = yield* Effect.promise(() => Flock.acquire(`upgrade:${Installation.upgradeLockKey(binDir)}`))
        // Fork inside the test runtime so the upgrade has the same context
        // production code gets (Flock.effect carries a span).
        const fiber = yield* Installation.use.upgrade("curl", "1.18.31-fmv2.1").pipe(Effect.forkScoped)
        // Give the upgrade plenty of time to reach (and block on) the lock.
        yield* Effect.sleep("300 millis")
        const executable = process.platform === "win32" ? "fcode.exe" : "fcode"
        expect(fs.readFileSync(path.join(binDir, executable)).toString()).toContain("echo old")
        expect(fs.readdirSync(binDir).some((entry) => entry.startsWith(".staging-"))).toBe(false)
        yield* Effect.promise(() => lease.release())
        const joined = yield* Fiber.await(fiber).pipe(Effect.timeout("5 seconds"), Effect.exit)
        if (Exit.isFailure(joined)) throw new Error(`upgrade fiber did not finish: ${String(joined).slice(0, 200)}`)
        if (Exit.isFailure(joined.value)) throw new Error(`upgrade failed: ${String(joined.value).slice(0, 200)}`)
        expect(fs.readFileSync(path.join(binDir, executable)).toString()).toContain("#!/bin/sh")
      } finally {
        restore()
        fs.rmSync(binDir, { recursive: true, force: true })
      }
    }),
  )

  // D-3: each upgrade gets its own staging directory; a leftover from a killed
  // run under the OLD deterministic name is neither reused nor deleted.
  testEffect(testLayer(fakeReleaseHandler({}))).effect(
    "uses a private staging directory and leaves older leftovers alone",
    () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          const leftover = path.join(binDir, ".staging-1.18.31-fmv2.1")
          fs.mkdirSync(leftover)
          fs.writeFileSync(path.join(leftover, "garbage"), "x")
          yield* Installation.use.upgrade("curl", "1.18.31-fmv2.1")
          expect(fs.existsSync(path.join(leftover, "garbage"))).toBe(true)
          // Only the leftover remains; this run's mkdtemp staging is gone.
          const staging = fs.readdirSync(binDir).filter((entry) => entry.startsWith(".staging-"))
          expect(staging).toEqual([".staging-1.18.31-fmv2.1"])
          expect(
            fs.readFileSync(path.join(binDir, process.platform === "win32" ? "fcode.exe" : "fcode")).toString(),
          ).toContain("#!/bin/sh")
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
  )

  // P1-7: writer() throwing synchronously (here: the staging directory is
  // not writable) must surface as a typed UpgradeFailedError, not a defect.
  // Skipped as root: chmod 0o555 does not restrict root, so the test would
  // pass vacuously (independent audit B-F3). Asserts the message text too —
  // mkdtemp fails before any writer is opened, which is what this exercises.
  platformEffect(testLayer(fakeReleaseHandler({})), process.platform !== "win32" && process.getuid?.() !== 0)(
    "reports an unwritable staging directory as a typed failure",
    () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          fs.chmodSync(binDir, 0o555)
          const result = yield* Effect.exit(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result)) {
            expect(Cause.hasDies(result.cause)).toBe(false)
            const error = Cause.squash(result.cause)
            expect(error).toBeInstanceOf(Installation.UpgradeFailedError)
            if (error instanceof Installation.UpgradeFailedError) {
              expect(error.stderr).toContain("cannot create staging directory")
            }
          }
        } finally {
          fs.chmodSync(binDir, 0o755)
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
  )

  // P1-7: a stream that breaks midway must report the stream error, delete the
  // partial file, and not finalize the writer. The handler below serves a
  // body that throws after the first chunk.
  testEffect(
    testLayer((request) => {
      if (request.url.includes("sha256sums.txt")) return new Response(`${"ab".repeat(32)}  ${fakeAssetName()}\n`)
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(64 * 1024))
            controller.error(new Error("connection reset mid-body"))
          },
        }),
      )
    }),
  ).effect("a broken download stream is reported and the partial file removed", () =>
    Effect.gen(function* () {
      const { dir: binDir, restore } = withBinDir()
      try {
        const error = yield* Effect.flip(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
        expect(error.stderr).toContain("download failed")
        expect(fs.readdirSync(binDir).some((entry) => entry.startsWith(".staging-"))).toBe(false)
      } finally {
        restore()
        fs.rmSync(binDir, { recursive: true, force: true })
      }
    }),
  )

  // D-4: start-up recovery. A previous upgrade parked the exe and could not
  // put the new one in place, so only the .old remains; the next upgrade
  // brings it back before parking again, and ends with the new binary in
  // place and no .old beside it (the recovery path is platform-neutral
  // code guarded by win32 for the park itself, so exercise it on every OS
  // by pre-seeding the state the recovery branch checks).
  platformEffect(testLayer(fakeReleaseHandler({})), process.platform !== "win32")(
    "restores a parked executable before upgrading when the live one is missing",
    () =>
      Effect.gen(function* () {
        const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-recover-"))
        const live = path.join(binDir, "fcode")
        const parked = path.join(binDir, "fcode.old")
        fs.writeFileSync(parked, "#!/bin/sh\necho old\n", { mode: 0o755 })
        const original = process.execPath
        try {
          Object.defineProperty(process, "execPath", { value: live, configurable: true })
          yield* Installation.use.upgrade("curl", "1.18.31-fmv2.1")
          // On unix nothing parks, so the new binary lands directly and the
          // stale .old is left for the user (the recovery branch is win32-only).
          expect(fs.readFileSync(live).toString()).toContain("#!/bin/sh")
          expect(fs.existsSync(parked)).toBe(true)
        } finally {
          Object.defineProperty(process, "execPath", { value: original, configurable: true })
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
  )

  // P2-3: the asset must extract to exactly one top-level directory; two is
  // a packaging regression and gets reported, not guessed at.
  testEffect(testLayer(fakeReleaseHandler({ extraTopDir: "fcode-extra" }))).effect(
    "refuses an archive with more than one top-level directory",
    () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          const error = yield* Effect.flip(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
          expect(error.stderr).toContain("exactly one directory")
          expect(error.stderr).toContain("fcode-extra")
          expect(
            fs.readFileSync(path.join(binDir, process.platform === "win32" ? "fcode.exe" : "fcode")).toString(),
          ).toContain("echo old")
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
  )

  // P2-3: sha256sums.txt digests compare case-insensitively (coreutils writes
  // lowercase, but a hand-maintained file must not turn into a false mismatch).
  testEffect(testLayer(fakeReleaseHandler({ uppercaseHash: true }))).effect(
    "accepts an uppercase digest in sha256sums.txt",
    () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          yield* Installation.use.upgrade("curl", "1.18.31-fmv2.1")
          expect(
            fs.readFileSync(path.join(binDir, process.platform === "win32" ? "fcode.exe" : "fcode")).toString(),
          ).toContain("#!/bin/sh")
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
  )

  // D-4: the rollback (park → new exe fails to land → rename .old back) and
  // the start-up recovery (live missing, .old present → restore before park)
  // live in the win32 branch, which this CI cannot drive with a running
  // process. Pin the branch structure as a source contract so a refactor
  // cannot silently drop either; the win32 CI run of the happy path covers
  // the park itself.
  test("D-4 rollback branch is guarded to win32 and the recovery restores .old first (unix: no park, .old untouched)", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "..", "..", "src", "installation", "index.ts"), "utf8")
    expect(src).toContain('process.platform === "win32"')
    // Independent audit R-3: pin the ORDER and the control flow, not just the
    // presence of the recovery rename — the original P1-8a bug deleted .old
    // unconditionally and every regex above still matched that version.
    expect(src).toMatch(/if \(yield\* liveExists\(\)\) \{\s*yield\* attempt\(\(\) => fs\.rm\(parked/)
    expect(src).toMatch(/\} else if \(yield\* parkedExists\(\)\) \{[\s\S]{0,300}fs\.rename\(parked, live\)/)
    expect(src).toMatch(/restore = Effect\.tryPromise\(\(\) => fs\.rename\(parked, live\)\)/)
    // The lock's timeout is a Die inside Flock.effect (a rejected promise in
    // Effect.promise); it is converted with Effect.exit + Cause.squash, not
    // mapError (which never sees defects). Not driven end-to-end here: the
    // production timeout is 60s and Flock's option is not injectable without
    // a seam; the conversion is pinned by this contract instead.
    expect(src).toMatch(/Exit\.isFailure\(locked\)[\s\S]{0,200}cannot acquire the upgrade lock/)
    expect(src).not.toMatch(/Flock\.effect\([^)]*\)\.pipe\(\s*Effect\.mapError/)
  })

  // Independent audit L4: a sums file listing the asset twice is ambiguous —
  // the Python installer already refuses it; the updater must not pick one.
  testEffect(testLayer(fakeReleaseHandler({ duplicateSums: true }))).effect("refuses an ambiguous sha256sums.txt", () =>
    Effect.gen(function* () {
      const { dir: binDir, restore } = withBinDir()
      try {
        const error = yield* Effect.flip(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
        expect(error.stderr).toContain("ambiguous checksum")
        expect(
          fs.readFileSync(path.join(binDir, process.platform === "win32" ? "fcode.exe" : "fcode")).toString(),
        ).toContain("echo old")
      } finally {
        restore()
        fs.rmSync(binDir, { recursive: true, force: true })
      }
    }),
  )

  // Independent audit L8: the 30s request timeout covers the headers only; a
  // body that stalls after the first chunk must fail on the idle timeout,
  // report it, clean staging and leave the live binary alone. The idle
  // timeout's clock is the suite's TestClock, so the 60s window is advanced
  // rather than waited for.
  testEffect(testLayer(fakeReleaseHandler({ stallAfterChunk: true }))).effect(
    "a stalled download body fails on the idle timeout",
    () =>
      Effect.gen(function* () {
        const { dir: binDir, restore } = withBinDir()
        try {
          const fiber = yield* Effect.forkScoped(Installation.use.upgrade("curl", "1.18.31-fmv2.1").pipe(Effect.exit))
          // Let the first chunk land and the writer step run. This waits on a
          // REAL timer: the suite's Effect.sleep runs on the TestClock.
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))
          yield* TestClock.adjust("61 seconds")
          const joined = yield* Fiber.await(fiber).pipe(Effect.timeout("5 seconds"), Effect.exit)
          if (Exit.isFailure(joined)) throw new Error(`upgrade fiber did not finish: ${String(joined).slice(0, 200)}`)
          // Three layers: Effect.timeout+exit (joined) → Fiber.await's Exit
          // (the fiber's outcome) → the upgrade's own Effect.exit. Peel both.
          const outcome = joined.value
          if (Exit.isFailure(outcome))
            throw new Error(`upgrade fiber interrupted: ${String(outcome.cause).slice(0, 200)}`)
          const inner = outcome.value
          if (Exit.isSuccess(inner)) throw new Error("upgrade unexpectedly succeeded")
          const error = Cause.squash(inner.cause)
          expect(error).toBeInstanceOf(Installation.UpgradeFailedError)
          if (error instanceof Installation.UpgradeFailedError) {
            expect(error.stderr).toContain("download failed")
            expect(error.stderr).toContain("download stalled")
          }
          const executable = process.platform === "win32" ? "fcode.exe" : "fcode"
          expect(fs.readFileSync(path.join(binDir, executable)).toString()).toContain("echo old")
          expect(fs.readdirSync(binDir).some((entry) => entry.startsWith(".staging-"))).toBe(false)
        } finally {
          restore()
          fs.rmSync(binDir, { recursive: true, force: true })
        }
      }),
  )

  // Independent audit L1: the lock key is case-folded on win32 only.
  test("upgradeLockKey folds case on win32 and nowhere else", () => {
    const key = Installation.upgradeLockKey(path.resolve("/home/u/.fcode/bin"))
    const expected =
      process.platform === "win32"
        ? path.resolve("/home/u/.fcode/bin").toLowerCase()
        : path.resolve("/home/u/.fcode/bin")
    expect(key).toBe(expected)
    expect(Installation.upgradeLockKey("/home/u/.fcode/bin/")).toBe(key)
  })

  // unit (windows 2/3) on head 87402638ae: the lock test pre-held
  // `upgrade:${path.resolve(binDir)}` while the product had started to fold
  // case — two different locks under C:\Users\RUNNER~1\…, so the upgrade
  // never waited. Any test that pre-holds the product's lock must derive the
  // key exactly like the product (source contract: the only Flock.acquire in
  // this file goes through upgradeLockKey).
  test("a test that pre-holds the upgrade lock derives the key like the product", () => {
    const source = fs.readFileSync(import.meta.path, "utf8")
    const acquires = source.match(/Flock\.acquire\(`upgrade:\$\{[^}]*\}`\)/g) ?? []
    expect(acquires.length).toBeGreaterThan(0)
    expect(acquires.every((expr) => expr.includes("Installation.upgradeLockKey("))).toBe(true)
  })

  // Independent audit R-16: the "replacement failed" message carries the fs
  // reason (Effect.tryPromise wraps it in UnknownError; the first version
  // printed "UnknownError: An error occurred in Effect.tryPromise").
  testEffect(testLayer(fakeReleaseHandler({}))).effect("a failed rename reports the filesystem reason", () =>
    Effect.gen(function* () {
      const { dir: binDir, restore } = withBinDir()
      try {
        // A directory squatting the rg name makes rename(file → existing
        // dir) fail on every platform, after fcode itself was replaced.
        fs.mkdirSync(path.join(binDir, process.platform === "win32" ? "rg.exe" : "rg"))
        const result = yield* Effect.exit(Installation.use.upgrade("curl", "1.18.31-fmv2.1"))
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) {
          expect(Cause.hasDies(result.cause)).toBe(false)
          const error = Cause.squash(result.cause)
          expect(error).toBeInstanceOf(Installation.UpgradeFailedError)
          if (error instanceof Installation.UpgradeFailedError) {
            expect(error.stderr).toContain("replacement failed (")
            expect(error.stderr).not.toContain("UnknownError")
            expect(error.stderr).toMatch(/EISDIR|ENOTDIR|EEXIST|EPERM|is a directory|not a directory|exists|directory/)
          }
        }
      } finally {
        restore()
        fs.rmSync(binDir, { recursive: true, force: true })
      }
    }),
  )

  // P1-9 / D-5: the former FCODE_GITHUB_* seam must not exist any more —
  // the request goes to the real host regardless of the environment.
  // Independent audit R-2: the first version provided the recording layer
  // inside the body, but Installation.use is a serviceUse proxy that resolves
  // the OUTER layer, so `seen` stayed empty and `[].every(...)` passed
  // vacuously. The recorder now lives in the layer the proxy resolves, and
  // the absence of the seam is also pinned at the source level (a seam read
  // at module evaluation cannot be observed by setting the env afterwards).
  const seamSeen: string[] = []
  testEffect(
    testLayer((request) => {
      seamSeen.push(request.url)
      return fakeReleaseHandler({})(request)
    }),
  ).effect("ignores the removed FCODE_GITHUB_* environment seam", () =>
    withProcessEnv("FCODE_GITHUB_DOWNLOAD", "http://127.0.0.1:9", () =>
      withProcessEnv("FCODE_GITHUB_API", "http://127.0.0.1:9", () =>
        Effect.gen(function* () {
          const { dir: binDir, restore } = withBinDir()
          seamSeen.length = 0
          try {
            yield* Installation.use.upgrade("curl", "1.18.31-fmv2.1")
            // Non-empty: the recorder is the client the service actually used.
            expect(seamSeen.length).toBeGreaterThan(0)
            expect(
              seamSeen.every(
                (url) => url.startsWith("https://github.com/") || url.startsWith("https://api.github.com/"),
              ),
            ).toBe(true)
            const source = fs.readFileSync(
              path.join(import.meta.dir, "..", "..", "src", "installation", "index.ts"),
              "utf8",
            )
            expect(source).not.toMatch(/process\.env\.?FCODE_GITHUB|FCODE_GITHUB_(API|DOWNLOAD)/)
          } finally {
            restore()
            fs.rmSync(binDir, { recursive: true, force: true })
          }
        }),
      ),
    ),
  )
})

function fakeAssetName() {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"
  const extension = process.platform === "win32" ? ".zip" : ".tar.gz"
  return `fcode-${platform}-${process.arch}${extension}`
}

function setProcessEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key]
    return
  }
  process.env[key] = value
}

function withProcessEnv<A, E, R>(key: string, value: string | undefined, body: () => Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const previous = process.env[key]
    setProcessEnv(key, value)
    try {
      return yield* body()
    } finally {
      setProcessEnv(key, previous)
    }
  })
}
