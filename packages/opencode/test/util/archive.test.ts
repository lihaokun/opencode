import { describe, expect, test } from "bun:test"
import path from "node:path"
import { expandArchiveCommand } from "../../src/util/archive"

// Review round 2 (P1-8b): the PowerShell command must take the archive path
// as a literal (so `[`/`]` in a user directory are not wildcards) and escape
// single quotes by doubling. Pure string assertion, so it runs on every CI
// platform even though the command itself only runs on win32. The input is
// resolved with the host's path module on purpose: the function is used with
// host paths, and a POSIX-looking input would be re-rooted under the drive
// cwd on Windows, which is exactly what the first version of this test got
// wrong (the production call passes a Windows path on Windows).
describe("Archive.expandArchiveCommand", () => {
  const base = path.resolve(path.sep, "home", "o'brien", ".fcode", "bin", ".staging-abc")

  test("uses -LiteralPath and escapes embedded single quotes", () => {
    const cmd = expandArchiveCommand(path.join(base, "fcode.zip"), path.join(base, "out"))
    expect(cmd).toContain(`-LiteralPath '${path.join(base, "fcode.zip").replaceAll("'", "''")}'`)
    expect(cmd).toContain(`-DestinationPath '${path.join(base, "out").replaceAll("'", "''")}'`)
    expect(cmd).not.toContain("-Path '")
    expect(cmd).not.toContain("o'brien")
  })

  test("keeps brackets literal (no globbing flags, no escaping needed inside quotes)", () => {
    const dir = path.resolve(path.sep, "Users", "[x]")
    const cmd = expandArchiveCommand(path.join(dir, "fcode.zip"), path.join(dir, "out"))
    expect(cmd).toContain(`-LiteralPath '${path.join(dir, "fcode.zip")}'`)
  })
})
