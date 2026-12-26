import { describe, expect, test } from "bun:test"
import ts from "typescript"
import fs from "node:fs"
import path from "node:path"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

// The module-level TuiConfig accessors (TuiConfig.get / pluginOrigins /
// waitForDependencies) build the real TuiConfig layer on first use, with the
// process.cwd() of that moment, and memoize it for the whole bun process (bun
// runs every file of a shard in one process). Inside the repository that layer
// walks up to <repo>/.opencode and, because the tui.json there declares a path
// plugin (ConfigPlugin.pluginFileUnder lets it through), installs
// @opencode-ai/plugin into it (#119). So a test that can reach an accessor has
// to build its config through the fixture (which always fills plugin_origins),
// stub TuiConfig.waitForDependencies, and stub TuiConfig.get before booting the
// run runtime.
//
// This is a source contract on purpose: the failure mode is a memoized runtime
// shared across files, so a behavioural assertion inside one file cannot see
// another file's bare call. Scope comes from the TypeScript syntax tree, not
// from lines: a call site is guarded when a matching stub appears in its own
// test()/it() callback, in a before()/after() hook of an enclosing describe(),
// or in the describe() body itself. Sibling tests never lend their stubs, and a
// module-level helper has to carry its own stub — it cannot borrow from the
// tests that call it. Comments and strings are not calls, so they can neither
// satisfy nor trip a rule.

const TEST_DIR = path.join(import.meta.dirname, "..", "..", "..")

// Builds the real TuiConfig layer on purpose, with its own cwd
// (Layer.provide) and a recording npm fake.
const ALLOW_REAL_LAYER = new Set(["test/config/tui.test.ts"])

type Call = { name: string; node: ts.CallExpression }
// A guard is satisfied for `call` when it finds its stub under `scope`, limited
// to the calls that end before `before` (hooks and describe bodies pass Infinity).
type Find = (call: Call, scope: ts.Node, before: number) => boolean
type Rule = {
  match: (name: string) => boolean
  guards: { name: string; find: Find }[]
  rule: string
}

const inScope =
  (find: (call: Call) => boolean): Find =>
  (call, scope, before) =>
    callsInside(scope, before).some((c) => find(c))

const isStub =
  (method: string): Find =>
  (call, scope, before) =>
    inScope((c) => {
      const [object, property] = c.node.arguments
      return (
        c.name === "spyOn" &&
        object?.getText() === "TuiConfig" &&
        property !== undefined &&
        ts.isStringLiteral(property) &&
        property.text === method
      )
    })(call, scope, before)

const usesFixture = (call: Call) => call.name === "createTuiResolvedConfig" || call.name === "mockTuiRuntime"

// The config value handed to a TuiPluginRuntime.init(...) call: the `config`
// (or shorthand `config`) property of its object argument.
function initConfig(call: Call): ts.Expression | undefined {
  const arg = call.node.arguments[0]
  if (arg === undefined || !ts.isObjectLiteralExpression(arg)) return undefined
  const prop = arg.properties.find((p) => p.name?.getText() === "config")
  if (prop === undefined) return undefined
  // `config` shorthand and `config: expr` both hand the same value to init.
  if (ts.isShorthandPropertyAssignment(prop)) return prop.name
  return ts.isPropertyAssignment(prop) ? prop.initializer : undefined
}

// init's config argument is built by a fixture entry point: an inline
// createTuiResolvedConfig/mockTuiRuntime call, a variable bound to one
// (`const config = f()`, `const { config } = f()`), a property of one
// (`mock.config`), or a call to a local helper whose body builds one.
// The body of a local helper `mk()` when `expr` calls it, so `config: mkConfig()`
// can be followed to the createTuiResolvedConfig inside.
function helperBody(expr: ts.CallExpression, sf: ts.SourceFile): ts.Node | undefined {
  if (!ts.isIdentifier(expr.expression)) return undefined
  const name = expr.expression.text
  let found: ts.Node | undefined
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return
    if (
      (ts.isFunctionDeclaration(node) && node.name?.text === name) ||
      (ts.isArrowFunction(node) && ts.isVariableDeclaration(node.parent) && node.parent.name.getText() === name)
    ) {
      found = node
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

// True when `expr` evaluates to a config built by the fixture: a direct
// createTuiResolvedConfig/mockTuiRuntime call, a variable bound to one, a
// property (`mock.config`) of one, or a call to a helper whose body builds one.
// Binding is resolved to the NEAREST declarator of that name that precedes the
// use inside the same test — a same-named variable in a sibling test never counts.
function fixtureBuilt(expr: ts.Expression, sf: ts.SourceFile, use: ts.Node, depth = 0): boolean {
  if (depth > 4) return false
  if (ts.isCallExpression(expr)) {
    if (usesFixture({ name: calleeName(expr), node: expr })) return true
    const body = helperBody(expr, sf)
    return body !== undefined && allCalls(body).some((c) => usesFixture(c))
  }
  if (!ts.isIdentifier(expr) && !ts.isPropertyAccessExpression(expr)) return false
  const name = ts.isIdentifier(expr) ? expr.text : ts.isIdentifier(expr.expression) ? expr.expression.text : undefined
  if (name === undefined) return false
  // Declarators of `name` visible from `use`: same enclosing test()/describe()
  // callback (or module top level), declared before the use.
  const scope = scopesOf(use)[0]?.node ?? sf
  // `const { config } = mockTuiRuntime(...)` binds `config` through an object
  // binding pattern, so match declarators by bound name, not by identifier.
  const declarations = allCalls(scope)
    .map((c) => c.node.parent)
    .filter((p) => ts.isVariableDeclaration(p))
    .filter(
      (p) =>
        p.name.getText() === name ||
        (ts.isObjectBindingPattern(p.name) &&
          p.name.elements.some((e) => (e.propertyName ?? e.name).getText() === name)),
    )
    .filter((p) => p.getEnd() <= use.getStart())
    .toSorted((a, b) => b.getEnd() - a.getEnd())
  const declaration = declarations[0]
  if (declaration === undefined) return false
  return fixtureBuilt(declaration.initializer!, sf, use, depth + 1)
}

// The declarator search is file-wide on purpose: a variable init reads is
// bound before the call by construction, so the `before` limit does not apply.
const fixtureConfig: Find = (call) => {
  const config = initConfig(call)
  return config !== undefined && fixtureBuilt(config, call.node.getSourceFile(), call.node)
}

// TuiPluginRuntime.init falls back to TuiConfig.pluginOrigins() unless the
// config carries plugin_origins; both fixture entry points always fill it
// (asserted below), so a fixture-built config is the guard.
const INIT: Rule = {
  match: (name) => name === "TuiPluginRuntime.init",
  guards: [{ name: "config built by createTuiResolvedConfig(...) / mockTuiRuntime(...)", find: fixtureConfig }],
  rule: "init's config does not come from the fixture (plugin_origins would fall back to the real TuiConfig)",
}

// init and addPlugin hand `() => TuiConfig.waitForDependencies()` to the plugin
// loader, which calls it on the retry path.
const WAIT: Rule = {
  match: (name) => name === "TuiPluginRuntime.init" || name === "TuiPluginRuntime.addPlugin",
  guards: [
    { name: 'spyOn(TuiConfig, "waitForDependencies")', find: isStub("waitForDependencies") },
    { name: "mockTuiRuntime(...)", find: inScope((call) => call.name === "mockTuiRuntime") },
  ],
  rule: "init/addPlugin can reach the real layer through waitForDependencies",
}

// Every entry point into the run runtime boot path (runtime.boot.ts) reads
// TuiConfig.get; resolveDiffStyle even swallows the failure, so a missing stub
// can stay green while the real layer gets built.
const BOOT: Rule = {
  match: (name) =>
    ["runInteractiveMode", "runInteractiveLocalMode", "resolveRunTuiConfig", "resolveDiffStyle"].includes(name),
  guards: [{ name: 'spyOn(TuiConfig, "get")', find: isStub("get") }],
  rule: "the run runtime boot path reads TuiConfig.get",
}

const BARE: Rule = {
  match: (name) => ["TuiConfig.get", "TuiConfig.pluginOrigins", "TuiConfig.waitForDependencies"].includes(name),
  guards: [],
  rule: "bare TuiConfig accessor builds the real layer; use the fixture, or allowlist the file",
}

const RULES = [INIT, WAIT, BOOT, BARE]

// test / it / describe / before|after(Each|All), with or without modifiers.
const SUITE = /^(test|it|describe)$|^(beforeEach|afterEach|beforeAll|afterAll)$/

function rootName(node: ts.CallExpression) {
  const callee = node.expression
  return ts.isPropertyAccessExpression(callee) ? callee.expression.getText() : callee.getText()
}

function suiteCall(node: ts.Node): ts.CallExpression | undefined {
  return ts.isCallExpression(node) && SUITE.test(rootName(node)) ? node : undefined
}

function callbackOf(node: ts.CallExpression) {
  return node.arguments.find((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))
}

// before/after hooks that are direct statements of a describe() body.
function hooksIn(body: ts.Block): ts.Node[] {
  return body.statements
    .filter((stmt) => ts.isExpressionStatement(stmt))
    .map((stmt) => suiteCall(stmt.expression))
    .filter((call) => call !== undefined && /^before|^after/.test(rootName(call)))
    .map((call) => callbackOf(call!))
    .filter((callback) => callback !== undefined)
}

// Where a stub may live for this call site: its own test()/hook callback, then
// each enclosing describe() body and that body's hooks. A call site inside a
// module-level helper gets only the helper itself. Inside the test's own
// callback a stub has to come BEFORE the call site (source order is execution
// order there); hooks and describe bodies always run first, so for them any
// position counts.
function scopesOf(node: ts.Node): { node: ts.Node; before: boolean }[] {
  const scopes: { node: ts.Node; before: boolean }[] = []
  let innermost = true
  for (let current = node.parent; current; current = current.parent) {
    const suite = suiteCall(current)
    if (suite === undefined) continue
    const callback = callbackOf(suite)
    if (callback === undefined || callback.getStart() > node.getStart() || node.getEnd() > callback.getEnd()) continue
    scopes.push({ node: callback, before: innermost })
    innermost = false
    const describe = rootName(suite) === "describe"
    if (describe && ts.isBlock(callback.body))
      hooksIn(callback.body).forEach((hook) => scopes.push({ node: hook, before: false }))
  }
  if (scopes.length > 0) return scopes
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current) || ts.isFunctionDeclaration(current)) {
      return [{ node: current, before: true }]
    }
  }
  return []
}

function calleeName(node: ts.CallExpression) {
  const callee = node.expression
  return ts.isPropertyAccessExpression(callee) ? `${callee.expression.getText()}.${callee.name.text}` : callee.getText()
}

// Every call anywhere under `root`.
function allCalls(root: ts.Node): Call[] {
  const out: Call[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) out.push({ name: calleeName(node), node })
    ts.forEachChild(node, visit)
  }
  visit(root)
  return out
}

// Calls directly under `root`'s own callback — nested test()/it()/describe()
// callbacks are skipped, so a sibling test's stub is never in scope — and
// optionally only those that end before `offset`.
function callsInside(root: ts.Node, offset = Number.POSITIVE_INFINITY): Call[] {
  return allCalls(root).filter((call) => {
    for (let p = call.node.parent; p !== undefined && p !== root; p = p.parent) {
      if (suiteCall(p) !== undefined) return false
    }
    return call.node.getEnd() <= offset
  })
}

function brokenBy(call: Call): Rule[] {
  return RULES.filter(
    (rule) =>
      rule.match(call.name) &&
      !rule.guards.some((guard) =>
        scopesOf(call.node).some((scope) =>
          guard.find(call, scope.node, scope.before ? call.node.getStart() : Number.POSITIVE_INFINITY),
        ),
      ),
  )
}

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) return []
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(file)
    return /\.test\.tsx?$/.test(file) ? [file] : []
  })

const files = walk(TEST_DIR)
  .map((file) => path.relative(TEST_DIR, file).split(path.sep).join("/"))
  .filter((file) => !ALLOW_REAL_LAYER.has(file))

const scanned = await Promise.all(
  files.map(async (file) => {
    const text = await Bun.file(path.join(TEST_DIR, file)).text()
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const calls = allCalls(source)
    return {
      file,
      source,
      calls,
      violations: calls.flatMap((call) =>
        brokenBy(call).map(
          (rule) =>
            `${file}:${source.getLineAndCharacterOfPosition(call.node.getStart(source)).line + 1}: ${call.name} — ${rule.rule} (scope needs ${rule.guards.map((guard) => guard.name).join(" | ")})`,
        ),
      ),
    }
  }),
)

const sites = (rule: Rule) => scanned.flatMap((entry) => entry.calls.filter((call) => rule.match(call.name))).length

describe("unit tests never build the real TuiConfig layer", () => {
  test("the fixture always fills plugin_origins", () => {
    expect(createTuiResolvedConfig().plugin_origins).toEqual([])
    expect(createTuiResolvedConfig({ plugin_origins: undefined }).plugin_origins).toEqual([])
  })

  test("found the call sites this contract covers", () => {
    expect(files.length).toBeGreaterThan(200)
    expect(files.map((file) => file.replace(/^test\//, ""))).toContain("cli/cmd/tui/attention.test.ts")
    expect(sites(INIT)).toBeGreaterThanOrEqual(32)
    expect(sites(WAIT)).toBeGreaterThanOrEqual(35)
    expect(sites(BOOT)).toBeGreaterThanOrEqual(6)
    expect(sites(BARE)).toBe(0)
  })

  const covered = scanned.filter((entry) => entry.calls.some((call) => RULES.some((rule) => rule.match(call.name))))
  test("every covered file is listed", () => {
    expect(covered.map((entry) => entry.file).toSorted()).toEqual([
      "test/cli/run/runtime.boot.test.ts",
      "test/cli/run/runtime.test.ts",
      "test/cli/tui/plugin-add.test.ts",
      "test/cli/tui/plugin-install.test.ts",
      "test/cli/tui/plugin-lifecycle.test.ts",
      "test/cli/tui/plugin-loader-entrypoint.test.ts",
      "test/cli/tui/plugin-loader-pure.test.ts",
      "test/cli/tui/plugin-loader.test.ts",
      "test/cli/tui/plugin-toggle.test.ts",
    ])
  })

  for (const entry of covered) {
    test(`${entry.file} keeps TuiConfig on stubs`, () => {
      expect(entry.violations).toEqual([])
    })
  }
})
