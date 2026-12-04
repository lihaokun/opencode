import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { cleanShellConfig, getShellConfigFile } from "../../src/cli/cmd/uninstall"

// getShellConfigFile resolves the profile candidates from Global.Path.home
// (OPENCODE_TEST_HOME aware) and XDG_CONFIG_HOME. The profile is placed at
// <home>/.bashrc — the first bash candidate — under an isolated test home, so
// the developer's real ~/.bashrc is never consulted (review round 2,
// P1-12iii: the old helper only isolated XDG_CONFIG_HOME, the 4th candidate,
// and a real profile carrying `# fcode` broke two tests).
async function withProfile(content: string, run: (file: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-uninstall-"))
  const file = path.join(dir, ".bashrc")
  fs.writeFileSync(file, content)
  const shell = process.env.SHELL
  const xdg = process.env.XDG_CONFIG_HOME
  const home = process.env.OPENCODE_TEST_HOME
  process.env.SHELL = "/bin/bash"
  process.env.XDG_CONFIG_HOME = path.join(dir, "xdg-config")
  process.env.OPENCODE_TEST_HOME = dir
  try {
    await run(file)
  } finally {
    if (shell === undefined) delete process.env.SHELL
    else process.env.SHELL = shell
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = xdg
    if (home === undefined) delete process.env.OPENCODE_TEST_HOME
    else process.env.OPENCODE_TEST_HOME = home
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const fcodeBlock = '# fcode\nexport PATH="$HOME/.fcode/bin:$PATH"\n'
const opencodeBlock = '# opencode\nexport PATH="$HOME/.opencode/bin:$PATH"\n'
const other = "export PATH=\"$HOME/.local/bin:$PATH\"\nalias ll='ls -l'\n"

describe("uninstall shell config cleaning", () => {
  // Review P2-4: fcode uninstall must only remove fcode's own PATH lines.
  // The official opencode's lines belong to a separate install (directories
  // are isolated by design) and are not fcode's to remove.
  test("removes only fcode's PATH block and keeps the official opencode's", async () => {
    await withProfile(other + opencodeBlock + fcodeBlock, async (file) => {
      await cleanShellConfig(file)
      expect(fs.readFileSync(file, "utf8")).toBe(other + opencodeBlock)
    })
  })

  test("removes a fish_add_path line under the fcode marker", async () => {
    await withProfile("# fcode\nfish_add_path --prepend /home/u/.fcode/bin\n" + other, async (file) => {
      await cleanShellConfig(file)
      expect(fs.readFileSync(file, "utf8")).toBe(other)
    })
  })

  test("does not touch a profile that only has the official opencode block", async () => {
    const content = other + opencodeBlock
    await withProfile(content, async (file) => {
      await cleanShellConfig(file)
      expect(fs.readFileSync(file, "utf8")).toBe(content)
    })
  })

  test("finds a profile that only carries the fcode marker", async () => {
    await withProfile(other + fcodeBlock, async (file) => {
      expect(await getShellConfigFile()).toBe(file)
    })
  })

  test("does not claim a profile that only carries the official marker", async () => {
    await withProfile(other + opencodeBlock, async () => {
      expect(await getShellConfigFile()).toBeNull()
    })
  })

  // Review round 2 (P1-11): the marker block is two lines — the PATH command
  // under `# fcode` goes whatever directory it names (fm-install.py
  // --install-dir ~/.local/bin writes that path).
  test("removes the PATH line under the marker even when it names another directory", async () => {
    await withProfile('export PATH="$HOME/.local/bin:$PATH"\n# fcode\nexport PATH=/home/u/.local/bin:"$PATH"\n', async (file) => {
      await cleanShellConfig(file)
      expect(fs.readFileSync(file, "utf8")).toBe('export PATH="$HOME/.local/bin:$PATH"\n')
    })
  })

  test("keeps PATH lines that merely contain .fcode but are not fcode's bin", async () => {
    const content = 'export PATH="$HOME/.fcode-tools/bin:$PATH"\n# fcode-custom\nexport PATH="$HOME/.local/bin:$PATH"\n'
    await withProfile(content, async (file) => {
      await cleanShellConfig(file)
      expect(fs.readFileSync(file, "utf8")).toBe(content)
    })
  })

  test("does not claim a profile whose only marker is a lookalike", async () => {
    await withProfile('export PATH="$HOME/.fcode-tools/bin:$PATH"\n# fcode-custom\n', async () => {
      expect(await getShellConfigFile()).toBeNull()
    })
  })
})
