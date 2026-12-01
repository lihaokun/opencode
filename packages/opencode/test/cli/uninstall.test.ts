import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { cleanShellConfig, getShellConfigFile } from "../../src/cli/cmd/uninstall"

async function withProfile(content: string, run: (file: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcode-uninstall-"))
  const file = path.join(dir, "bash", ".bashrc")
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, content)
  // getShellConfigFile walks bash candidates in order (~/.bashrc, ...,
  // $XDG_CONFIG_HOME/bash/.bashrc) and returns the first that exists. The
  // real home is not ours to touch, so the profile lives under an isolated
  // XDG_CONFIG_HOME — the only candidate the test can point at a tmpdir.
  const shell = process.env.SHELL
  const xdg = process.env.XDG_CONFIG_HOME
  process.env.SHELL = "/bin/bash"
  process.env.XDG_CONFIG_HOME = dir
  try {
    await run(file)
  } finally {
    if (shell === undefined) delete process.env.SHELL
    else process.env.SHELL = shell
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = xdg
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
})
