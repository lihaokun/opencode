import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { cleanShellConfig, getShellConfigFile, getShellConfigFiles } from "../../src/cli/cmd/uninstall"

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
    setEnv("SHELL", shell)
    setEnv("XDG_CONFIG_HOME", xdg)
    setEnv("OPENCODE_TEST_HOME", home)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function setEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key]
    return
  }
  process.env[key] = value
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

  // Review round 2 (P1-11) → independent audit R-5 / decision D-C (oracle
  // revised): the first fix removed whatever PATH command followed the
  // marker, which also ate a user's own PATH line under their own bare
  // `# fcode` comment. Uninstall now only recognises the installer's default
  // directory (~/.fcode/bin); a `--install-dir` line names a directory it
  // never knew and is left for the user (documented in FORK_INSTALL.md).
  test("leaves the marker block alone when its PATH line names another directory (--install-dir)", async () => {
    const content = 'export PATH="$HOME/.local/bin:$PATH"\n# fcode\nexport PATH=/home/u/.local/bin:"$PATH"\n'
    await withProfile(content, async (file) => {
      expect(await getShellConfigFile()).toBeNull()
      await cleanShellConfig(file)
      expect(fs.readFileSync(file, "utf8")).toBe(content)
    })
  })

  // R-5: a bare marker comment followed by the user's own PATH line is not
  // fcode's — neither claimed nor rewritten.
  test("does not claim or rewrite a profile whose marker is a bare comment over the user's own PATH line", async () => {
    const content = 'export EDITOR=vim\n# fcode\nexport PATH="$HOME/bin:$PATH"\n'
    await withProfile(content, async (file) => {
      expect(await getShellConfigFile()).toBeNull()
      await cleanShellConfig(file)
      expect(fs.readFileSync(file, "utf8")).toBe(content)
    })
  })

  // R-5: every candidate carrying a block is cleaned, not only the first.
  test("cleans every candidate that carries a block, not just the first", async () => {
    await withProfile(other + fcodeBlock, async (file) => {
      // A second candidate: the XDG bash rc (4th in the bash list).
      const xdg = path.join(process.env.XDG_CONFIG_HOME!, "bash", ".bashrc")
      fs.mkdirSync(path.dirname(xdg), { recursive: true })
      fs.writeFileSync(xdg, "# fcode\nfish_add_path --prepend /home/u/.fcode/bin\n" + other)
      const files = await getShellConfigFiles()
      expect(files.sort()).toEqual([file, xdg].sort())
      for (const candidate of files) await cleanShellConfig(candidate)
      expect(fs.readFileSync(file, "utf8")).toBe(other)
      expect(fs.readFileSync(xdg, "utf8")).toBe(other)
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
