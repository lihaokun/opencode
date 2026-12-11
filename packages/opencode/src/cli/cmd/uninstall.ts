import type { Argv } from "yargs"
import { UI } from "../ui"
import * as prompts from "@clack/prompts"
import { Installation } from "../../installation"
import { Global } from "@opencode-ai/core/global"
import fs from "fs/promises"
import path from "path"
import os from "os"
import { Filesystem } from "@/util/filesystem"

interface UninstallArgs {
  keepConfig: boolean
  keepData: boolean
  dryRun: boolean
  force: boolean
}

interface RemovalTargets {
  directories: Array<{ path: string; label: string; keep: boolean }>
  shellConfigs: string[]
  binary: string | null
}

export const UninstallCommand = {
  command: "uninstall",
  describe: "uninstall fcode and remove all related files",
  builder: (yargs: Argv) =>
    yargs
      .option("keep-config", {
        alias: "c",
        type: "boolean",
        describe: "keep configuration files",
        default: false,
      })
      .option("keep-data", {
        alias: "d",
        type: "boolean",
        describe: "keep session data and snapshots",
        default: false,
      })
      .option("dry-run", {
        type: "boolean",
        describe: "show what would be removed without removing",
        default: false,
      })
      .option("force", {
        alias: "f",
        type: "boolean",
        describe: "skip confirmation prompts",
        default: false,
      }),

  handler: async (args: UninstallArgs) => {
    UI.empty()
    UI.println(UI.logo("  "))
    UI.empty()
    prompts.intro("Uninstall fcode")

    const method = await Installation.method()
    prompts.log.info(`Installation method: ${method}`)

    const targets = await collectRemovalTargets(args, method)

    await showRemovalSummary(targets, method)

    if (!args.force && !args.dryRun) {
      const confirm = await prompts.confirm({
        message: "Are you sure you want to uninstall?",
        initialValue: false,
      })
      if (!confirm || prompts.isCancel(confirm)) {
        prompts.outro("Cancelled")
        return
      }
    }

    if (args.dryRun) {
      prompts.log.warn("Dry run - no changes made")
      prompts.outro("Done")
      return
    }

    await executeUninstall(method, targets)

    prompts.outro("Done")
  },
}

async function collectRemovalTargets(args: UninstallArgs, method: Installation.Method): Promise<RemovalTargets> {
  const directories: RemovalTargets["directories"] = [
    { path: Global.Path.data, label: "Data", keep: args.keepData },
    { path: Global.Path.cache, label: "Cache", keep: false },
    { path: Global.Path.config, label: "Config", keep: args.keepConfig },
    { path: Global.Path.state, label: "State", keep: false },
  ]

  const shellConfigs = method === "curl" ? await getShellConfigFiles() : []
  const binary = method === "curl" ? process.execPath : null

  return { directories, shellConfigs, binary }
}

async function showRemovalSummary(targets: RemovalTargets, method: Installation.Method) {
  prompts.log.message("The following will be removed:")

  for (const dir of targets.directories) {
    const exists = await fs
      .access(dir.path)
      .then(() => true)
      .catch(() => false)
    if (!exists) continue

    const size = await getDirectorySize(dir.path)
    const sizeStr = formatSize(size)
    const status = dir.keep ? UI.Style.TEXT_DIM + "(keeping)" : ""
    const prefix = dir.keep ? "○" : "✓"

    prompts.log.info(`  ${prefix} ${dir.label}: ${shortenPath(dir.path)} ${UI.Style.TEXT_DIM}(${sizeStr})${status}`)
  }

  if (targets.binary) {
    prompts.log.info(`  ✓ Binary: ${shortenPath(targets.binary)}`)
  }

  for (const file of targets.shellConfigs) {
    prompts.log.info(`  ✓ Shell PATH in ${shortenPath(file)}`)
  }
}

async function executeUninstall(method: Installation.Method, targets: RemovalTargets) {
  const spinner = prompts.spinner()
  const errors: string[] = []

  for (const dir of targets.directories) {
    if (dir.keep) {
      prompts.log.step(`Skipping ${dir.label} (--keep-${dir.label.toLowerCase()})`)
      continue
    }

    const exists = await fs
      .access(dir.path)
      .then(() => true)
      .catch(() => false)
    if (!exists) continue

    spinner.start(`Removing ${dir.label}...`)
    const err = await fs.rm(dir.path, { recursive: true, force: true }).catch((e) => e)
    if (err) {
      spinner.stop(`Failed to remove ${dir.label}`, 1)
      errors.push(`${dir.label}: ${err.message}`)
      continue
    }
    spinner.stop(`Removed ${dir.label}`)
  }

  for (const file of targets.shellConfigs) {
    spinner.start(`Cleaning ${shortenPath(file)}...`)
    const err = await cleanShellConfig(file).catch((e) => e)
    if (err) {
      spinner.stop(`Failed to clean ${shortenPath(file)}`, 1)
      errors.push(`Shell config ${shortenPath(file)}: ${err.message}`)
    } else {
      spinner.stop(`Cleaned ${shortenPath(file)}`)
    }
  }

  if (method === "curl" && targets.binary) {
    UI.empty()
    // The installer puts fcode and rg side by side; neither is removed by
    // this command (a running executable cannot delete itself reliably), so
    // both are named (independent audit L5).
    const binDir = path.dirname(targets.binary)
    prompts.log.message("To finish removing the binaries, run:")
    prompts.log.info(`  rm "${targets.binary}"`)
    prompts.log.info(`  rm "${path.join(binDir, process.platform === "win32" ? "rg.exe" : "rg")}" 2>/dev/null`)
    if (binDir.includes(".fcode")) {
      // Only succeeds once the directory is empty (LSP servers and other
      // tools installed under ~/.fcode/bin keep it alive).
      prompts.log.info(`  rmdir "${binDir}" 2>/dev/null`)
    }
  }

  if (errors.length > 0) {
    UI.empty()
    prompts.log.warn("Some operations failed:")
    for (const err of errors) {
      prompts.log.error(`  ${err}`)
    }
  }

  UI.empty()
  prompts.log.success("Thank you for using fcode!")
}

// A profile "belongs to fcode" when it carries a PATH entry into fcode's own
// bin directory — the installer's block (the `# fcode` marker followed by the
// PATH command it wrote) or a standalone line. A bare `# fcode` comment does
// NOT count (independent audit R-5 / decision D-C): the previous version
// claimed any profile with the marker and deleted the next line whatever it
// named, which ate a user's own PATH line under their own comment. The
// installer (script/fm-install.py) writes `"\n# fcode\n" + <command> + "\n"`
// with the command `export PATH=<dir>:"$PATH"` / `fish_add_path --prepend
// <dir>`, <dir> defaulting to ~/.fcode/bin.
const MARKER = "# fcode"
const isPathCommand = (trimmed: string) => trimmed.startsWith("export PATH=") || trimmed.startsWith("fish_add_path")
// Only the default install directory is recognisable on its own; a
// `--install-dir` line names a directory uninstall never knew (D-C).
const isFcodePath = (trimmed: string) => isPathCommand(trimmed) && trimmed.includes("/.fcode/bin")
// The installer's block: the marker line, then its PATH command.
const blockAt = (lines: string[], index: number) =>
  lines[index]?.trim() === MARKER && isFcodePath(lines[index + 1] ?? "")
const ownsProfile = (content: string) => {
  const lines = content.split("\n")
  return lines.some((line, index) => blockAt(lines, index) || isFcodePath(line.trim()))
}

// Every candidate carrying one of fcode's PATH entries — not just the first:
// the installer may have been run from different shells, and a block in a
// later candidate must not survive because an earlier one was cleaned
// (independent audit R-5).
export async function getShellConfigFiles(): Promise<string[]> {
  const shell = path.basename(process.env.SHELL || "bash")
  // Global.Path.home honours OPENCODE_TEST_HOME, so tests can isolate the
  // real profile lookup (os.homedir() ignored it — review round 2, P1-12iii).
  const home = Global.Path.home
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, ".config")

  const configFiles: Record<string, string[]> = {
    fish: [path.join(xdgConfig, "fish", "config.fish")],
    zsh: [
      path.join(home, ".zshrc"),
      path.join(home, ".zshenv"),
      path.join(xdgConfig, "zsh", ".zshrc"),
      path.join(xdgConfig, "zsh", ".zshenv"),
    ],
    bash: [
      path.join(home, ".bashrc"),
      path.join(home, ".bash_profile"),
      path.join(home, ".profile"),
      path.join(xdgConfig, "bash", ".bashrc"),
      path.join(xdgConfig, "bash", ".bash_profile"),
    ],
    ash: [path.join(home, ".ashrc"), path.join(home, ".profile")],
    sh: [path.join(home, ".profile")],
  }

  const candidates = configFiles[shell] || configFiles.bash
  const found: string[] = []
  for (const file of candidates) {
    const exists = await fs
      .access(file)
      .then(() => true)
      .catch(() => false)
    if (!exists) continue

    // Only fcode's own entries: the official opencode keeps its own install
    // directory and PATH lines, and removing those is not fcode's to do.
    if (ownsProfile(await Filesystem.readText(file).catch(() => ""))) found.push(file)
  }

  return found
}

export const getShellConfigFile = async () => (await getShellConfigFiles())[0] ?? null

export async function cleanShellConfig(file: string) {
  const content = await Filesystem.readText(file)
  const lines = content.split("\n")

  const filtered: string[] = []
  let skipNext = false

  for (const [index, line] of lines.entries()) {
    // The PATH command that belongs to the marker removed just above.
    if (skipNext) {
      skipNext = false
      continue
    }
    // The installer's block: marker and its PATH line go together.
    if (blockAt(lines, index)) {
      skipNext = true
      continue
    }
    // A standalone PATH entry into fcode's own bin directory.
    if (isFcodePath(line.trim())) continue

    filtered.push(line)
  }

  while (filtered.length > 0 && filtered[filtered.length - 1].trim() === "") {
    filtered.pop()
  }

  const output = filtered.join("\n") + "\n"
  await Filesystem.write(file, output)
}

async function getDirectorySize(dir: string): Promise<number> {
  let total = 0

  const walk = async (current: string) => {
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => [])

    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (entry.isFile()) {
        const stat = await fs.stat(full).catch(() => null)
        if (stat) total += stat.size
      }
    }
  }

  await walk(dir)
  return total
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function shortenPath(p: string): string {
  const home = os.homedir()
  if (p.startsWith(home)) {
    return p.replace(home, "~")
  }
  return p
}
