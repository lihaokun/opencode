// Unit test: import-time alias behavior via subprocess (ESM import-time side effect)
import { describe, expect, it } from "bun:test"
import path from "path"

// `undefined` values delete the variable from the child's environment, so a
// test can prove the alias copies rather than inherits a pre-set OPENCODE_X.
const run = (env: Record<string, string | undefined>, code: string) => {
  const proc = Bun.spawnSync({
    cmd: ["bun", "-e", code],
    env: { ...process.env, ...env },
    cwd: path.join(import.meta.dir, "..", ".."),
    stdout: "pipe",
  })
  return proc.stdout.toString().trim()
}

describe("env-alias (import-time side effect)", () => {
  it("copies set FCODE_X to unset OPENCODE_X", () => {
    const out = run(
      { FCODE_LOG_LEVEL: "DEBUG", OPENCODE_LOG_LEVEL: undefined },
      `import "./src/env-alias"; console.log(process.env.OPENCODE_LOG_LEVEL)`,
    ).trim()
    expect(out).toBe("DEBUG")
  })

  it("explicit OPENCODE_X wins, alias skipped", () => {
    const out = run(
      { FCODE_LOG_LEVEL: "DEBUG", OPENCODE_LOG_LEVEL: "INFO" },
      `import "./src/env-alias"; console.log(process.env.OPENCODE_LOG_LEVEL)`,
    ).trim()
    expect(out).toBe("INFO")
  })

  it("unset FCODE leaves OPENCODE untouched", () => {
    const out = run(
      { OPENCODE_LOG_LEVEL: "WARN" },
      `import "./src/env-alias"; console.log(process.env.OPENCODE_LOG_LEVEL)`,
    ).trim()
    expect(out).toBe("WARN")
  })

  it("keys outside the alias list are not copied", () => {
    const out = run(
      { FCODE_VERSION: "9.9.9" },
      `import "./src/env-alias"; console.log(process.env.OPENCODE_VERSION ?? "unset")`,
    ).trim()
    expect(out).toBe("unset")
  })
})

// Alignment: every user-facing flag.ts key must be reachable through the
// alias table. The architecture doc promised a mechanical check that never
// existed; without one the list silently drifts (it already had — four keys
// were absent). Exclusions must be justified here, not just omitted.
describe("env-alias alignment with flag.ts", () => {
  // Process-internal identity/machinery, not user configuration: the entry
  // client label (set programmatically by acp.ts/desktop), the plugin meta
  // cache file override (internal state plumbing), and the workspace
  // correlation id (set by the control plane). None of these is a setting a
  // user writes in their shell. OPENCODE_PURE is NOT one of them (review
  // round 2, P2-4): it backs the user-facing `--pure` flag and is reachable
  // as FCODE_PURE.
  const EXCLUDED = new Set(["OPENCODE_CLIENT", "OPENCODE_PLUGIN_META_FILE", "OPENCODE_WORKSPACE_ID"])

  it("covers every flag.ts key except the documented exclusions", async () => {
    const flagSource = await Bun.file(
      path.join(import.meta.dir, "..", "..", "..", "core", "src", "flag", "flag.ts"),
    ).text()
    const flagKeys = [...new Set([...flagSource.matchAll(/"?(OPENCODE_[A-Z_0-9]+)"?/g)].map((m) => m[1]))].filter(
      (key) => !key.startsWith("OPENCODE_TEST_"),
    )
    expect(flagKeys.length).toBeGreaterThan(20)

    const aliasSource = await Bun.file(path.join(import.meta.dir, "..", "..", "src", "env-alias.ts")).text()
    const aliasTargets = new Set([...aliasSource.matchAll(/"(OPENCODE_[A-Z_0-9]+)"\s*\]/g)].map((m) => m[1]))

    const missing = flagKeys.filter((key) => !aliasTargets.has(key) && !EXCLUDED.has(key))
    expect(missing).toEqual([])
    // And the exclusion list must not grow stale either.
    const stale = [...EXCLUDED].filter((key) => !flagKeys.includes(key))
    expect(stale).toEqual([])
  })

  // Reverse direction: an alias whose OPENCODE side is read nowhere in src is
  // a dangling switch — the user sets it, nothing reads it (that is how
  // OPENCODE_ALWAYS_NOTIFY_UPDATE survived after its only consumer was deleted).
  // Readers = any "OPENCODE_X" / process.env.OPENCODE_X literal in
  // packages/opencode/src or packages/core/src, outside env-alias.ts itself.
  it("has no alias whose target is read nowhere", async () => {
    const aliasSource = await Bun.file(path.join(import.meta.dir, "..", "..", "src", "env-alias.ts")).text()
    const aliasTargets = [...aliasSource.matchAll(/"(OPENCODE_[A-Z_0-9]+)"\s*\]/g)].map((m) => m[1])
    const root = path.join(import.meta.dir, "..", "..", "..")
    const readKeys = new Set<string>()
    const walk = async (dir: string) => {
      for (const entry of await Array.fromAsync(new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: dir, absolute: true }))) {
        if (entry.endsWith(path.join("src", "env-alias.ts"))) continue
        const text = await Bun.file(entry).text()
        for (const m of text.matchAll(/OPENCODE_[A-Z_0-9]+/g)) readKeys.add(m[0])
      }
    }
    await walk(path.join(root, "opencode", "src"))
    await walk(path.join(root, "core", "src"))
    const dangling = aliasTargets.filter((key) => !readKeys.has(key))
    expect(dangling).toEqual([])
  })

  // Second flag surface (review round 2, P2-4): the user-facing switches
  // served through RuntimeFlags (effect Config) are not registered in
  // flag.ts, so the alignment test above never saw them. Every OPENCODE_*
  // key that file reads must be reachable through the alias table too, under
  // the same exclusion list.
  it("covers every runtime-flags.ts key except the documented exclusions", async () => {
    const source = await Bun.file(path.join(import.meta.dir, "..", "..", "src", "effect", "runtime-flags.ts")).text()
    const keys = [...new Set([...source.matchAll(/"(OPENCODE_[A-Z_0-9]+)"/g)].map((m) => m[1]))]
    expect(keys.length).toBeGreaterThan(20)

    const aliasSource = await Bun.file(path.join(import.meta.dir, "..", "..", "src", "env-alias.ts")).text()
    const aliasTargets = new Set([...aliasSource.matchAll(/"(OPENCODE_[A-Z_0-9]+)"\s*\]/g)].map((m) => m[1]))

    const missing = keys.filter((key) => !aliasTargets.has(key) && !EXCLUDED.has(key))
    expect(missing).toEqual([])
  })
})

// FCODE_PURE must reach the --pure readers (Flag.OPENCODE_PURE is a getter
// evaluated at call time; RuntimeFlags.pure reads Config at layer build), so
// an import-time copy is sufficient — verified in a subprocess like the
// precedence tests above.
describe("env-alias OPENCODE_PURE", () => {
  // The RuntimeFlags reader is Config.boolean over the process env, the same
  // decoding `effect/runtime-flags.ts` performs (via its ConfigProvider).
  const probe = (value: string) =>
    run(
      { FCODE_PURE: value, OPENCODE_PURE: undefined },
      `import "./src/env-alias"; const { Flag } = await import("@opencode-ai/core/flag/flag"); const { Config, ConfigProvider, Effect } = await import("effect"); const decoded = await Effect.runPromise(Config.boolean("OPENCODE_PURE").pipe(Config.withDefault(false), Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(process.env))))); console.log(JSON.stringify([process.env.OPENCODE_PURE, Flag.OPENCODE_PURE, decoded]))`,
    ).trim()

  it("copies FCODE_PURE to OPENCODE_PURE (both readers see it)", () => {
    // Independent audit R-6 (decision D-G): the two readers parse differently
    // (Flag.truthy: "true"/"1"; Config.boolean: 10 literals). "0"/"1" are the
    // values that agree everywhere and the ones to recommend.
    expect(probe("1")).toBe(JSON.stringify(["1", true, true]))
    expect(probe("0")).toBe(JSON.stringify(["0", false, false]))
  })
})
