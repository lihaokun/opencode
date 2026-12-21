import { expect, test } from "bun:test"
import { localCommandEnv } from "../../src/mcp"

test("local MCP launches both CLI names in Bun mode, including installed paths", () => {
  for (const cmd of ["fcode", "/Users/u/.fcode/bin/fcode", "fcode.exe", "opencode", "C:\\bin\\fcode.exe"]) {
    expect(localCommandEnv(cmd)).toEqual({ BUN_BE_BUN: "1" })
  }
  expect(localCommandEnv("C:\\bin\\FCODE.EXE", "win32")).toEqual({ BUN_BE_BUN: "1" })
  expect(localCommandEnv("OpenCode.exe", "win32")).toEqual({ BUN_BE_BUN: "1" })
  for (const cmd of ["npx", "node", "/fcode/node", "my-fcode", "FCODE"]) {
    expect(localCommandEnv(cmd, "linux")).toEqual({})
  }
})
