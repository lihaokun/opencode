// Review round 2 (P1-5 / D-2): the completion script yargs generates binds
// to — and calls back — whatever `.scriptName()` says. With "opencode" it
// registered `_opencode_yargs_completions` for the command `opencode`, so
// `fcode <Tab>` fell through to filename completion and, with the official
// binary on PATH, completed against it. Both shells are asserted because the
// templates differ (bash `complete`, zsh `compdef`).
import { describe, expect, test } from "bun:test"
import path from "node:path"

const packageRoot = path.join(import.meta.dirname, "..", "..")
const entry = path.join(packageRoot, "src", "index.ts")

async function completion(shell: string) {
  const child = Bun.spawn({
    cmd: ["bun", entry, "completion"],
    cwd: packageRoot,
    env: { ...process.env, SHELL: shell },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`completion exited ${code}\n${stdout}\n${stderr}`)
  return stdout
}

describe("fcode completion", () => {
  test("bash script binds and calls back fcode", async () => {
    const script = await completion("/bin/bash")
    expect(script).toContain("fcode --get-yargs-completions")
    expect(script).toMatch(/complete -o bashdefault -o default -F _fcode_yargs_completions fcode/)
    expect(script).not.toContain("opencode")
  })

  test("zsh script binds and calls back fcode", async () => {
    const script = await completion("/bin/zsh")
    expect(script).toContain("#compdef fcode")
    expect(script).toContain("fcode --get-yargs-completions")
    expect(script).toMatch(/compdef _fcode_yargs_completions fcode/)
    expect(script).not.toContain("opencode")
  })
})
