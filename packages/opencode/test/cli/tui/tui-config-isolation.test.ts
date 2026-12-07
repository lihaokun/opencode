import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

// The module-level TuiConfig accessors (TuiConfig.get / pluginOrigins /
// waitForDependencies) build the real TuiConfig layer on first use, with the
// process.cwd() of that moment, and memoize it for the whole bun process (bun
// runs every file of a shard in one process). Inside the repository that layer
// walks up to <repo>/.opencode and installs @opencode-ai/plugin into it
// (#119). Every test that can reach an accessor therefore has to hand
// TuiPluginRuntime.init its own `plugin_origins` (or mock the runtime), and
// every test that boots the run runtime has to stub TuiConfig.get.
//
// This is a source contract on purpose: the failure mode is a memoized runtime
// shared across files, so a behavioural assertion inside one file cannot see
// another file's bare call. Scope is decided by line, not by parsing: a test
// body runs from its `test(`/`it(` line to the next `test(`/`describe(`/`it(`
// line of the same indentation. These files are flat enough for that, and
// regex literals with quotes make any string-aware tokenizer unreliable here.

const tuiDir = import.meta.dir
const runDir = path.join(tuiDir, "..", "run")

const START = /^(\s*)(?:test|it)(?:\.\w+)*\s*\(/
const SIBLING = /^(\s*)(?:test|it|describe)(?:\.\w+)*\s*\(/

type Rule = { call: RegExp; guards: RegExp[]; rule: string }

const INIT: Rule = {
  call: /TuiPluginRuntime\.init\(/,
  guards: [/plugin_origins/, /mockTuiRuntime\(/],
  rule: "TuiPluginRuntime.init without plugin_origins or mockTuiRuntime()",
}
const BOOT: Rule = {
  call: /\brunInteractive(?:Local)?Mode\(/,
  guards: [/spyOn\(\s*TuiConfig\s*,\s*"get"/],
  rule: 'run runtime booted without spyOn(TuiConfig, "get")',
}

// The body of the test that owns `line`: from the nearest preceding START line
// to the next sibling at the same indentation.
function bodyAround(lines: string[], line: number): { text: string; first: number } {
  let first = line
  while (first >= 0 && !START.test(lines[first])) first--
  if (first < 0) return { text: lines[line] ?? "", first: line }
  const indent = lines[first].match(START)?.[1].length ?? 0
  let last = lines.length - 1
  for (let i = first + 1; i < lines.length; i++) {
    const m = lines[i].match(SIBLING)
    if (m && (m[1]?.length ?? 0) === indent) {
      last = i - 1
      break
    }
  }
  return { text: lines.slice(first, last + 1).join("\n"), first }
}

function assertIsolated(file: string, source: string, rules: Rule[]) {
  const lines = source.split("\n")
  for (const { call, guards, rule } of rules) {
    for (let i = 0; i < lines.length; i++) {
      if (!call.test(lines[i])) continue
      const { text } = bodyAround(lines, i)
      if (guards.some((g) => g.test(text))) continue
      throw new Error(`${file}:${i + 1}: ${rule}`)
    }
  }
}

describe("unit tests never build the real TuiConfig layer", () => {
  const read = (file: string) => fs.readFileSync(file, "utf8")
  const tuiTests = fs
    .readdirSync(tuiDir)
    .filter((f) => /\.test\.tsx?$/.test(f) && f !== path.basename(import.meta.path))
  const runTests = fs.readdirSync(runDir).filter((f) => /^runtime.*\.test\.tsx?$/.test(f))

  test("found the test files this contract covers", () => {
    expect(tuiTests.length).toBeGreaterThan(5)
    expect(runTests.length).toBeGreaterThan(0)
  })

  for (const name of tuiTests) {
    test(`${name} isolates every TuiPluginRuntime.init`, () => {
      assertIsolated(name, read(path.join(tuiDir, name)), [INIT])
    })
  }

  for (const name of runTests) {
    test(`${name} stubs TuiConfig.get before booting the run runtime`, () => {
      assertIsolated(name, read(path.join(runDir, name)), [BOOT])
    })
  }
})
