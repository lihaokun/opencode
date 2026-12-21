import { describe, expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import fc from "fast-check"
import { ConfigPlugin } from "../../src/config/plugin"

// Pure-function coverage for the SDK gate predicate (issue #67). The
// integration cases live in config.test.ts / tui.test.ts; these pin the
// resolution rules of pluginFilePath and the subtree test of pluginFileUnder,
// including the shapes the independent audit (round 2, R-8/R-9) found
// mis-resolved by the first version.

const origin = (spec: ConfigPlugin.Origin["spec"], source: string): ConfigPlugin.Origin => ({
  spec,
  source,
  scope: "local",
})

describe("ConfigPlugin.pluginFilePath", () => {
  test("file:// URL, absolute path, and npm spec", () => {
    expect(ConfigPlugin.pluginFilePath(`file://${path.resolve("/cfg/p.ts")}`, "/cfg/opencode.json")).toBe(
      path.resolve("/cfg/p.ts"),
    )
    expect(ConfigPlugin.pluginFilePath(path.resolve("/cfg/p.ts"), "/cfg/opencode.json")).toBe(path.resolve("/cfg/p.ts"))
    expect(ConfigPlugin.pluginFilePath("some-npm-plugin", "/cfg/opencode.json")).toBeUndefined()
  })

  test("relative spec under OPENCODE_CONFIG_CONTENT and remote sources resolves from cwd (loader fallback)", () => {
    expect(ConfigPlugin.pluginFilePath("./p.ts", "OPENCODE_CONFIG_CONTENT")).toBe(path.resolve(process.cwd(), "p.ts"))
    expect(ConfigPlugin.pluginFilePath("./p.ts", "https://example.test/config.json")).toBe(
      path.resolve(process.cwd(), "p.ts"),
    )
  })

  test("a relative spec with a plain-path source fails closed — no extname guessing (R-8)", () => {
    // A dotted DIRECTORY source must not be mistaken for a file (the first
    // version resolved this to /tmp/x.ts, one level up).
    expect(ConfigPlugin.pluginFilePath("./x.ts", path.resolve("/tmp/x.y"))).toBeUndefined()
    // An extensionless FILE source must not be mistaken for a directory.
    expect(ConfigPlugin.pluginFilePath("./p.ts", path.resolve("/etc/fcode-config"))).toBeUndefined()
  })

  test("an unparseable file:// URL fails closed", () => {
    expect(ConfigPlugin.pluginFilePath("file://%", "/cfg/opencode.json")).toBeUndefined()
  })
})

describe("ConfigPlugin.pluginFileUnder", () => {
  const dir = path.resolve("/home/u/.opencode")
  const inside = (name: string) => `file://${path.join(dir, name)}`

  test("true for a file in the dir or a nested subdir, false outside and for sibling prefixes", () => {
    expect(ConfigPlugin.pluginFileUnder(dir, [origin(inside("p.ts"), "x.json")])).toBe(true)
    expect(ConfigPlugin.pluginFileUnder(dir, [origin(inside("plugins/deep/p.ts"), "x.json")])).toBe(true)
    expect(
      ConfigPlugin.pluginFileUnder(dir, [origin(`file://${path.resolve("/home/u/.opencode-other/p.ts")}`, "x.json")]),
    ).toBe(false)
    expect(ConfigPlugin.pluginFileUnder(dir, [origin(`file://${path.resolve("/home/u/p.ts")}`, "x.json")])).toBe(false)
  })

  test("only contained paths match, including at a filesystem root", () => {
    const segment = fc.stringMatching(/^[a-zA-Z0-9_-]{1,16}$/)
    fc.assert(
      fc.property(segment, fc.array(segment, { maxLength: 5 }), segment, (name, subdirs, file) => {
        const base = path.join(dir, name)
        const child = path.join(base, ...subdirs, file + ".ts")
        const under = (root: string, spec: ConfigPlugin.Origin["spec"]) =>
          ConfigPlugin.pluginFileUnder(root, [origin(spec, "x.json")])
        for (const root of [base, base + path.sep, path.parse(base).root]) {
          expect(under(root, child)).toBe(true)
          expect(under(root, [pathToFileURL(child).href, {}])).toBe(true)
          expect(under(root, "plugin-" + name)).toBe(false)
          expect(under(root, "file://%/" + name)).toBe(false)
        }
        expect(under(base, path.join(base + "-sibling", file))).toBe(false)
        expect(under(base, `${base}${path.sep}..${path.sep}${file}.ts`)).toBe(false)
      }),
      { seed: 82067, numRuns: 250 },
    )
  })

  test("a trailing slash on the dir compares equal", () => {
    expect(ConfigPlugin.pluginFileUnder(dir + path.sep, [origin(inside("p.ts"), "x.json")])).toBe(true)
  })

  test("case differences fold on win32 and darwin, compare exactly elsewhere (R-9)", () => {
    // Evaluated with the host's path module: on posix this is a plain string
    // compare (case-sensitive by design); on win32/darwin the fold applies.
    const upper = dir.toUpperCase()
    const result = ConfigPlugin.pluginFileUnder(upper, [origin(inside("p.ts"), "x.json")])
    const expected = process.platform === "win32" || process.platform === "darwin"
    expect(result).toBe(expected)
  })

  test("undefined plugin paths (npm specs, fail-closed shapes) never count", () => {
    expect(ConfigPlugin.pluginFileUnder(dir, [origin("some-npm-plugin", "x.json"), origin("./p.ts", "/tmp/x.y")])).toBe(
      false,
    )
  })
})
