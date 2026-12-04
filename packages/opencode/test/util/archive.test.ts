import { describe, expect, test } from "bun:test"
import { expandArchiveCommand } from "../../src/util/archive"

// Review round 2 (P1-8b): the PowerShell command must take the archive path
// as a literal (so `[`/`]` in a user directory are not wildcards) and escape
// single quotes by doubling. Pure string assertion, so it runs on every CI
// platform even though the command itself only runs on win32.
describe("Archive.expandArchiveCommand", () => {
  test("uses -LiteralPath and escapes embedded single quotes", () => {
    const cmd = expandArchiveCommand("/home/o'brien/.fcode/bin/.staging-abc/fcode.zip", "/home/o'brien/.fcode/bin/.staging-abc/out")
    expect(cmd).toContain("-LiteralPath '/home/o''brien/.fcode/bin/.staging-abc/fcode.zip'")
    expect(cmd).toContain("-DestinationPath '/home/o''brien/.fcode/bin/.staging-abc/out'")
    expect(cmd).not.toContain("-Path '")
    expect(cmd).not.toContain("o'brien")
  })

  test("keeps brackets literal (no globbing flags, no escaping needed inside quotes)", () => {
    const cmd = expandArchiveCommand("/Users/[x]/fcode.zip", "/Users/[x]/out")
    expect(cmd).toContain("-LiteralPath '/Users/[x]/fcode.zip'")
  })
})
