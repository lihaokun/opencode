import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

// Independent audit (PR #82, review round 2, R-10/R-12): the user-visible
// rename missed the places that SHELL OUT or render UI text rather than go
// through yargs describe strings. `fcode pr` spawned the literal `opencode`
// binary (broken when only fcode is installed); the `--mini` UI said
// "OpenCode" in its header, placeholders and hints. These are source
// contracts: the strings are only reachable through an interactive UI or a
// real GitHub checkout, which the unit suite does not drive.
const read = (...parts: string[]) =>
  fs.readFileSync(path.join(import.meta.dirname, "..", "..", "src", ...parts), "utf8")

describe("rename residue (round 2 audit)", () => {
  test("fcode pr runs this binary, never a literal `opencode` from PATH", () => {
    const source = read("cli", "cmd", "pr.ts")
    expect(source).toContain("Process.spawn([process.execPath, ...opencodeArgs]")
    expect(source).toContain('Process.text([process.execPath, "import", sessionUrl]')
    expect(source).not.toMatch(/Process\.(spawn|text)\(\["opencode"/)
    expect(source).not.toContain("Starting opencode")
  })

  test("the --mini UI is named fcode", () => {
    for (const file of [
      ["cli", "cmd", "run", "splash.ts"],
      ["cli", "cmd", "run", "permission.shared.ts"],
    ]) {
      expect(read(...file)).not.toContain("OpenCode")
    }
    for (const file of [
      ["cli", "cmd", "run", "footer.permission.tsx"],
      ["cli", "cmd", "run", "footer.prompt.tsx"],
    ]) {
      expect(read(...file)).not.toMatch(/Tell OpenCode|close OpenCode/)
    }
    expect(read("cli", "cmd", "run", "splash.ts")).toContain('"fcode", right, undefined, TextAttributes.BOLD')
  })

  test("ACP terminal-auth points at fcode", () => {
    const source = read("acp", "service.ts")
    expect(source).toContain('command: "fcode"')
    expect(source).not.toContain('command: "opencode"')
  })
})

describe("fcode branding", () => {
  test("both mini badges use the f glyph and run passes the CLI name", () => {
    const splash = read("cli/cmd/run/splash.ts")
    expect(splash.match(/logo\.left\.slice\(1\)/g)).toHaveLength(2)
    expect(splash).not.toContain("go.right.slice(1)")
    expect(read("cli/cmd/run.ts")).toContain('$0: "fcode"')
  })

  test("the local MCP transport runs fcode in Bun mode", () => {
    const source = read("mcp/index.ts")
    expect(source).toMatch(/name === "fcode".*BUN_BE_BUN: "1"/)
    expect(source).toContain("...localCommandEnv(cmd)")
  })

  for (const file of [
    "app.tsx",
    "attention.ts",
    "component/error-component.tsx",
    "component/dialog-status.tsx",
    "routes/session/permission.tsx",
    "routes/session/sidebar.tsx",
    "util/error.ts",
    "util/presentation.ts",
    "feature-plugins/home/tips-view.tsx",
    "feature-plugins/sidebar/footer.tsx",
  ]) {
    test(`${file} keeps the fork name in user-facing text`, () => {
      const source = read("../../tui/src", file)
      expect(source.includes("fcode") || /<b>f<\/b>[\s\S]*?<b>code<\/b>/.test(source)).toBe(true)
      // Provider names and the GitHub /opencode command belong to upstream.
      expect(source).not.toMatch(/\bOpenCode\b(?! (?:Zen|Go)\b)|(?<!\/)\bopencode\s|~\/\.config\/opencode|OC \| /)
      expect(source).not.toMatch(/<b>\s*Open\s*<\/b>[\s\S]*?<b>\s*Code\s*<\/b>/i)
      expect(source).not.toContain('DEFAULT_TITLE = "opencode"')
    })
  }
})
