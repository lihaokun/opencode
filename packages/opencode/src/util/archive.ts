import path from "path"
import * as Process from "./process"
import { which } from "@opencode-ai/core/util/which"

// PowerShell single-quoted literal: the only escape is doubling embedded
// single quotes. -LiteralPath keeps `[`/`]` in a user directory from being
// read as wildcards (-Path does that — review round 2, P1-8b). Same shape as
// core/src/ripgrep/binary.ts.
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`

// Exported for a platform-independent test: the command is only ever run on
// win32, but its quoting can be asserted anywhere.
export function expandArchiveCommand(zipPath: string, destDir: string) {
  // $global:ProgressPreference suppresses PowerShell's blue progress bar popup
  return `$global:ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath ${literal(path.resolve(zipPath))} -DestinationPath ${literal(path.resolve(destDir))} -Force`
}

export async function extractZip(zipPath: string, destDir: string) {
  if (process.platform === "win32") {
    const shell = which("pwsh.exe") ?? "powershell.exe"
    const result = await Process.run(
      [shell, "-NoProfile", "-NonInteractive", "-Command", expandArchiveCommand(zipPath, destDir)],
      {
        nothrow: true,
      },
    )
    if (result.code !== 0) {
      throw new Error(
        result.stderr.toString().trim() || result.stdout.toString().trim() || `Expand-Archive exited ${result.code}`,
      )
    }
    return
  }

  await Process.run(["unzip", "-o", "-q", zipPath, "-d", destDir])
}

export * as Archive from "./archive"
