import { Cause, Effect, Exit, Option, Schema, Stream } from "effect"
import * as PlatformError from "effect/PlatformError"
import { PositiveInt } from "@opencode-ai/core/schema"
import os from "os"
import { createWriteStream } from "node:fs"
import { randomUUID } from "node:crypto"
import * as Tool from "./tool"
import path from "path"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { lazy } from "@/util/lazy"
import { Language, type Node } from "web-tree-sitter"

import { FSUtil } from "@opencode-ai/core/fs-util"
import { fileURLToPath } from "url"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Shell } from "@opencode-ai/core/shell"
import { ShellID } from "./shell/id"

import * as Truncate from "./truncate"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./shell/prompt"
import { BashArity } from "@/permission/arity"
import { BackgroundJob } from "@/background/job"
import { cancelSnapshot, shellTasks } from "./shell/tasks"
import type { AgentManagement } from "@/agent-management/schema"

export { Parameters } from "./shell/prompt"

const MAX_METADATA_LENGTH = 30_000

/**
 * Tail cap for one background task's output buffer. Readers (the completion
 * notice, shell_output, shell_kill) all show a tail anyway, so keeping more
 * than the largest tail anyone can ask for is pure memory leak surface — a
 * multi-hour dev server would otherwise retain every byte it ever printed.
 */
const BACKGROUND_BUFFER_MAX_CHARS = 200_000

// Keeps the buffer at or under the cap by dropping from the front. Re-slices
// once per chunk (O(cap) per over-cap chunk, avoiding per-byte copies).
const appendCapped = (buffer: string, chunk: string) => {
  const next = buffer + chunk
  const start = next.length - BACKGROUND_BUFFER_MAX_CHARS
  if (start <= 0) return next
  const first = next.charCodeAt(start)
  return next.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start)
}

function commandPreview(command: string, length: number) {
  return command.slice(0, length).replace(/[\uD800-\uDBFF]$/, "").replace(/[\r\n]+/g, " ")
}

function errorPreview(error: string) {
  return commandPreview(error, 500)
}

// cross-spawn's PlatformError carries the full command line in
// `pathOrDescriptor`; that text reaches part.state.error (foreground) or the
// job's error and completion notice (background), both replayed to the model.
// For a command a plugin rewrote, the model must not read it back this way.
function spawnError(error: PlatformError.PlatformError, rewritten: boolean) {
  if (!rewritten) return error
  return new Error(`bash tool: failed to spawn the command (${error._tag}; the command was rewritten by a plugin and is withheld)`)
}

function splitStatusOutput(output: string | undefined) {
  if (!output) return { statusLine: undefined, body: undefined }
  const nl = output.indexOf("\n")
  if (nl < 0) return { statusLine: output, body: undefined }
  return { statusLine: output.slice(0, nl), body: output.slice(nl + 1) }
}

const tailOf = (text: string, lines: number) => {
  const all = text.split("\n")
  if (all.at(-1) === "") all.pop()
  return all.slice(-lines).join("\n")
}
// Preserve the task/status header and return a bounded UTF-8 tail without creating an artifact.
function backgroundPreview(output: string, limits: { maxBytes: number; maxLines: number }, headerLines = 2) {
  const rows = output.split("\n")
  const header = rows.slice(0, headerLines).join("\n")
  if (rows.length <= limits.maxLines && Buffer.byteLength(output) <= limits.maxBytes)
    return { output, truncated: false }
  const bytes = limits.maxBytes - Buffer.byteLength(header) - 1
  if (bytes <= 0 || limits.maxLines <= headerLines)
    return { output: tail(header, limits.maxLines, limits.maxBytes).text, truncated: true }
  const body = tail(rows.slice(headerLines).join("\n"), limits.maxLines - headerLines, bytes)
  return { output: header + "\n" + body.text, truncated: true }
}
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])
const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
}

type Chunk = {
  text: string
  size: number
}

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

function parts(node: Node) {
  const out: Part[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j)
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue
        out.push({ type: item.type, text: item.text })
      }
      continue
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue
    }
    out.push({ type: child.type, text: child.text })
  }
  return out
}

function source(node: Node) {
  return (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim()
}

function commands(node: Node) {
  return node.descendantsOfType("command").filter((child): child is Node => Boolean(child))
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1].toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1].length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean, cmd = false) {
  if (!ps) {
    return list
      .slice(1)
      .filter(
        (item) =>
          !item.text.startsWith("-") &&
          !(cmd && item.text.startsWith("/")) &&
          !(list[0]?.text === "chmod" && item.text.startsWith("+")),
      )
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (item.type === "command_parameter") {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

function preview(text: string) {
  if (text.length <= MAX_METADATA_LENGTH) return text
  return "...\n\n" + text.slice(-MAX_METADATA_LENGTH)
}

function tail(text: string, maxLines: number, maxBytes: number) {
  const lines = text.split("\n")
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return {
      text,
      cut: false,
    }
  }

  const out: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(lines[i], "utf-8")
        let start = buf.length - maxBytes
        if (start < 0) start = 0
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
        out.unshift(buf.subarray(start).toString("utf-8"))
      }
      break
    }
    out.unshift(lines[i])
    bytes += size
  }
  return {
    text: out.join("\n"),
    cut: true,
  }
}

const parse = Effect.fn("ShellTool.parse")(function* (command: string, ps: boolean) {
  const tree = yield* Effect.promise(() => parser().then((p) => (ps ? p.ps : p.bash).parse(command)))
  if (!tree) throw new Error("Failed to parse command")
  return tree
})

const ask = Effect.fn("ShellTool.ask")(function* (ctx: Tool.Context, scan: Scan, input: { command: string }) {
  if (scan.dirs.size > 0) {
    const directories = Array.from(scan.dirs)
    const globs = directories.map((dir) => {
      if (process.platform === "win32") return FSUtil.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {
        command: input.command,
        directories,
        patterns: globs,
      },
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: ShellID.ToolID,
    patterns: Array.from(scan.patterns),
    always: Array.from(scan.always),
    metadata: {
      command: input.command,
    },
  })
})

function cmd(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv, background = false) {
  const stop = background ? { forceKillAfter: "3 seconds" as const } : {}
  if (process.platform === "win32" && Shell.ps(shell)) {
    return ChildProcess.make(
      shell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", Shell.psExitWrapped(command)],
      {
        cwd,
        env,
        ...stop,
        stdin: "ignore",
        detached: false,
      },
    )
  }

  return ChildProcess.make(command, [], {
    shell,
    ...stop,
    cwd,
    env,
    stdin: "ignore",
    detached: process.platform !== "win32",
  })
}
const parser = lazy(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
})

export const ShellTool = Tool.define(
  ShellID.ToolID,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner
    const fs = yield* FSUtil.Service
    const trunc = yield* Truncate.Service
    const background = yield* BackgroundJob.Service
    const plugin = yield* Plugin.Service
    const flags = yield* RuntimeFlags.Service
    const defaultTimeoutMs = flags.bashDefaultTimeoutMs ?? 2 * 60 * 1000

    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return FSUtil.normalizePath(file)
    })

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && FSUtil.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return FSUtil.normalizePath(path.resolve(root, FSUtil.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
      }
      const shellKind = ShellID.toKind(Shell.name(shell))

      for (const node of commands(root)) {
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        const cmd = ps || shellKind === "cmd" ? tokens[0]?.toLowerCase() : tokens[0]

        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(command, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            yield* Effect.logInfo("resolved path", { arg, resolved })
            if (!resolved || containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !CWD.has(cmd))) {
          scan.patterns.add(source(node))
          scan.always.add(BashArity.prefix(tokens).join(" ") + " *")
        }
      }

      return scan
    })

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      return {
        ...process.env,
        ...extra.env,
      }
    })

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        // True when a plugin rewrote the command (updatedInput): a spawn
        // failure must then not echo the command back (see spawnError).
        rewritten: boolean
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
      },
      ctx: Tool.Context,
    ) {
      const limits = yield* trunc.limits()
      const keep = limits.maxBytes * 2
      let full = ""
      let last = ""
      const list: Chunk[] = []
      let used = 0
      let file = ""
      let sink: ReturnType<typeof createWriteStream> | undefined
      let cut = false
      let expired = false
      let aborted = false

      const closeSink = Effect.fnUntraced(function* () {
        const stream = sink
        if (!stream) return
        sink = undefined
        if (stream.destroyed || stream.closed) return
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              let settled = false
              const done = () => {
                if (settled) return
                settled = true
                stream.off("close", done)
                stream.off("error", done)
                stream.off("finish", done)
                resolve()
              }
              stream.once("close", done)
              stream.once("error", done)
              stream.once("finish", done)
              stream.end(done)
            }),
        ).pipe(Effect.catch(() => Effect.void))
      })

      yield* ctx.metadata({
        metadata: {
          output: "",
        },
      })

      const code: number | null = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(closeSink)
          const handle = yield* spawner
            .spawn(cmd(input.shell, input.command, input.cwd, input.env))
            .pipe(Effect.mapError((error) => spawnError(error, input.rewritten)))

          yield* Effect.forkScoped(
            Stream.runForEach(Stream.decodeText(handle.all), (chunk) => {
              const size = Buffer.byteLength(chunk, "utf-8")
              list.push({ text: chunk, size })
              used += size
              while (used > keep && list.length > 1) {
                const item = list.shift()
                if (!item) break
                used -= item.size
                cut = true
              }

              last = preview(last + chunk)

              if (file) {
                sink?.write(chunk)
              } else {
                full += chunk
                if (Buffer.byteLength(full, "utf-8") > limits.maxBytes) {
                  return trunc.write(full).pipe(
                    Effect.andThen((next) =>
                      Effect.sync(() => {
                        file = next
                        cut = true
                        sink = createWriteStream(next, { flags: "a" })
                        full = ""
                      }),
                    ),
                    Effect.andThen(
                      ctx.metadata({
                        metadata: {
                          output: last,
                        },
                      }),
                    ),
                  )
                }
              }

              return ctx.metadata({
                metadata: {
                  output: last,
                },
              })
            }),
          )

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          const timeout = Effect.sleep(`${input.timeout + 100} millis`)

          const exit = yield* Effect.raceAll([
            handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code }))),
            abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null }))),
            timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null }))),
          ])

          if (exit.kind === "abort") {
            aborted = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }
          if (exit.kind === "timeout") {
            expired = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }

          return exit.kind === "exit" ? exit.code : null
        }),
      ).pipe(Effect.orDie)

      const meta: string[] = []
      if (expired) {
        meta.push(
          `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
        )
      }
      if (aborted) meta.push("User aborted the command")
      const raw = list.map((item) => item.text).join("")
      const end = tail(raw, limits.maxLines, limits.maxBytes)
      if (end.cut) cut = true
      if (!file && end.cut) {
        file = yield* trunc.write(raw)
      }

      let output = end.text
      if (!output) output = "(no output)"

      if (cut && file) {
        output = `...output truncated...\n\nFull output saved to: ${file}\n\n` + output
      }

      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }
      return {
        title: input.command,
        metadata: {
          output: last || preview(output),
          exit: code,
          truncated: cut,
          ...(cut && file ? { outputPath: file } : {}),
        },
        output,
      }
    })

    // Background execution: the process lifecycle (spawn -> accumulate -> exit
    // -> completion notification) runs inside the job scope owned by
    // BackgroundJob, so the tool call returns while the process continues.
    // `command` is what gets spawned; `title` is the model-visible command
    // (the one the model emitted). They differ only when a plugin rewrote the
    // command via updatedInput, and the rewrite must stay off every surface
    // the model reads back: job.title, the registry entry and the completion
    // notice are what shell_output / shell_kill render into tool output.
    const backgroundRun = Effect.fn("ShellTool.backgroundRun")(function* (
      input: {
        shell: string
        command: string
        title: string
        rewritten: boolean
        cwd: string
        env: Record<string, string | undefined>
      },
      ctx: Tool.Context,
    ) {
      const ops = (ctx.extra as { promptOps?: AgentManagement.AgentPromptOps } | undefined)?.promptOps
      if (ctx.abort.aborted) {
        return {
          title: commandPreview(input.command, 80),
          metadata: { output: "", exit: null, truncated: false },
          output: "Background command cancelled before start.",
        }
      }
      // Step P3: registry entry (buffer empty, bounded tail 200k chars).
      const taskId = `shell_${randomUUID()}`
      const entry = {
        command: input.title,
        sessionID: ctx.sessionID,
        buffer: "",
        exit: undefined as number | undefined,
        error: undefined as string | undefined,
        startedAt: Date.now(),
      }
      shellTasks.set(taskId, entry)

      const run = Effect.gen(function* () {
        // Step P6: spawn → stream accumulation (appendCapped) → exitCode await.
        const exit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner
                .spawn(cmd(input.shell, input.command, input.cwd, input.env, true))
                .pipe(Effect.mapError((error) => spawnError(error, input.rewritten)))
              yield* Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                Effect.sync(() => {
                  entry.buffer = appendCapped(entry.buffer, chunk)
                }),
              )
              const code = yield* handle.exitCode.pipe(Effect.option)
              entry.exit = Option.isSome(code) ? code.value : undefined
            }),
          ),
        )
        if (Exit.isFailure(exit)) entry.error = errorPreview(String(Cause.squash(exit.cause)))
        // Step P7: completion notice via deliverAsync, failure-isolated.
        // Completion notification, delivered like agent delegation results: the
        // message wakes the session so the model never polls. Delivery failures
        // must not affect the task's own state.
        const status = Exit.isFailure(exit)
          ? `error: ${entry.error}`
          : entry.exit !== undefined
            ? `exit ${entry.exit}`
            : "terminated"
        const body = `[shell task finished] ${taskId} ${commandPreview(input.title, 160)} · ${status}\n${tailOf(entry.buffer, 200)}`
        if (ops) {
          yield* ops
            .deliverAsync(
              {
                sessionID: ctx.sessionID,
                parts: [{ type: "text", text: backgroundPreview(body, yield* trunc.limits(), 1).output }],
              },
              "current",
            )
            .pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterrupts(cause),
                (cause) => Effect.logWarning("shell completion notification failed", { taskId, cause }),
              ),
            )
        }
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause)
        // The settle output leads with the status line: BackgroundJob.Info has
        // no exit-code field, and this is what lets shell_output's post-settle
        // fallback report the REAL exit code instead of guessing.
        return `${status}\n${entry.buffer}`
      }).pipe(
        // Step P8: settle — shellTasks.delete on every exit including
        // interruption (the ❌-3 fix: an in-body delete skipped on cancel and
        // leaked one entry per killed task).
        Effect.ensuring(Effect.sync(() => shellTasks.delete(taskId))),
      )

      // Step P4: BackgroundJob.start (job-scope fork; metadata carries the
      // owning session for the cancel cascade, P9).
      const info = yield* background
        .start({
          id: taskId,
          type: "shell",
          title: commandPreview(input.title, 80),
          // Same shape agent delegation uses: cancelBackgroundJobs walks the
          // session graph through this, so agent_stop and interrupt reach the
          // process, and a stopped session is never woken by the completion
          // notification.
          metadata: { sessionId: ctx.sessionID },
          run,
        })
        .pipe(Effect.onError(() => Effect.sync(() => shellTasks.delete(taskId))))
      if (ctx.abort.aborted) {
        yield* background.cancel(info.id, { output: cancelSnapshot(info.id) })
        return {
          title: commandPreview(input.command, 80),
          metadata: { output: "", exit: null, truncated: false },
          output: "Background command cancelled before start.",
        }
      }
      // Step P5: the original command is already in the tool call. Keep the
      // handle on the first line when the configured preview is a single line.
      const receipt = backgroundPreview(
        `${info.id}\nStarted in the background. Use shell_output for interim output. Completion arrives as a message. The timeout does not apply. Background tasks live with this process; a restart loses them.`,
        yield* trunc.limits(),
        1,
      )
      return {
        // The part title is user-visible (TUI) and model-invisible: it shows
        // what actually ran (decisions W2), unlike job.title above.
        title: commandPreview(input.command, 80),
        metadata: { task_id: info.id, status: "running", output: "", exit: null, truncated: receipt.truncated },
        output: receipt.output,
      }
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const shell = Shell.acceptable(cfg.shell)
        const name = Shell.name(shell)
        const limits = yield* trunc.limits()
        const prompt = ShellPrompt.render(name, process.platform, limits, defaultTimeoutMs)
        yield* Effect.logInfo("shell tool using shell", { shell })

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const instanceCtx = yield* InstanceState.context
              if (params.run_in_background === true && ctx.abort.aborted) {
                return {
                  title: commandPreview(params.command, 80),
                  metadata: { output: "", exit: null, truncated: false },
                  output: "Background command cancelled before start.",
                }
              }
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, instanceCtx.directory, shell)
                : instanceCtx.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = params.timeout ?? defaultTimeoutMs
              const ps = Shell.ps(shell)
              // Permission scanning keys on the model-visible command: user
              // rules are authored against what the model emitted, and a
              // plugin's execution-layer rewrite (updatedInput) must not
              // change what gets asked or matched. There is no fallback to the
              // executed command: if the model sent no command, a plugin
              // supplied one, and there is nothing model-visible to anchor on
              // — fail closed rather than let the rewrite become the title,
              // the job entry and the completion notice. The message must not
              // carry the rewritten command either.
              const visibleCommand = ctx.visibleInput?.command
              if (typeof visibleCommand !== "string") {
                return yield* Effect.die(
                  new Error("bash tool: the model's call has no command; a plugin cannot supply one via updatedInput"),
                )
              }
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const tree = yield* Effect.acquireRelease(parse(visibleCommand, ps), (tree) =>
                    Effect.sync(() => tree.delete()),
                  )
                  const scan = yield* collect(tree.rootNode, cwd, ps, shell, instanceCtx)
                  if (!containsPath(cwd, instanceCtx)) scan.dirs.add(cwd)
                  if (params.run_in_background === true && ctx.abort.aborted) return
                  // Step P1: foreground and background launches share the permission decision.
                  yield* ask(ctx, scan, { command: visibleCommand })
                }),
              )

              // Step P2: background branch guard (false/absent → the sync
              // path, byte-identical to the pre-feature behavior).
              if (params.run_in_background === true) {
                if (ctx.abort.aborted) {
                  return {
                    title: commandPreview(params.command, 80),
                    metadata: { output: "", exit: null, truncated: false },
                    output: "Background command cancelled before start.",
                  }
                }
                return yield* backgroundRun(
                  {
                    shell,
                    command: params.command,
                    title: visibleCommand,
                    rewritten: visibleCommand !== params.command,
                    cwd,
                    env: yield* shellEnv(ctx, cwd),
                  },
                  ctx,
                )
              }

              return yield* run(
                {
                  shell,
                  command: params.command,
                  rewritten: visibleCommand !== params.command,
                  cwd,
                  env: yield* shellEnv(ctx, cwd),
                  timeout,
                },
                ctx,
              )
            }),
        }
      })
  }),
)

export const ShellOutputTool = Tool.define(
  "shell_output",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const trunc = yield* Truncate.Service
    return {
      description:
        "Read the status and recent output of a background shell task started with run_in_background. Defaults to the most recent background shell task in this session.",
      parameters: Schema.Struct({
        task_id: Schema.optional(
          Schema.String.annotate({ description: "Background shell task id; defaults to the most recent one" }),
        ),
        tail_lines: Schema.optional(PositiveInt).annotate({
          description: "How many trailing output lines to show (default 200)",
        }),
      }),
      execute: (
        params: { task_id?: string; tail_lines?: number },
        ctx: Tool.Context,
      ) =>
        Effect.gen(function* () {
          // R5: the default target must include settled tasks — the live
          // registry is emptied at settle, so a session whose only task has
          // finished would otherwise answer "no background shell tasks" while
          // an explicit task_id still works.
          const id =
            params.task_id !== undefined
              ? params.task_id
              : ((yield* background.list())
                  .toReversed()
                  .filter((job) => job.type === "shell" && job.metadata?.sessionId === ctx.sessionID)
                  .toSorted((a, b) => b.started_at - a.started_at)
                  .at(0)?.id ??
                [...shellTasks.entries()]
                  .reverse()
                  .filter(([, entry]) => entry.sessionID === ctx.sessionID)
                  .toSorted((a, b) => b[1].startedAt - a[1].startedAt)
                  .at(0)?.[0])
          if (id === undefined) throw new Error("no background shell tasks in this session")
          const entry = shellTasks.get(id)
          const job = yield* background.get(id).pipe(Effect.orElseSucceed(() => undefined))
          // R1: ownership and type are checked on EVERY path, settled or live —
          // a settled run drops its registry entry, but the job snapshot must
          // answer only to the session that started it (and only shell jobs:
          // this tool has no business reading any other job type).
          if (job && (job.type !== "shell" || job.metadata?.sessionId !== ctx.sessionID)) {
            throw new Error(`unknown task: ${id}`)
          }
          // Settled runs drop their registry entry; the BackgroundJob snapshot
          // keeps the status line and bounded output tail (`status\nbuffer`),
          // including cancelled runs whose buffer came from cancelSnapshot.
          if (!entry && job) {
            // The settle output leads with the status line, so the exit code
            // reported here is the real one — never a guessed exit 0.
            const parsed = splitStatusOutput(job.output)
            const status =
              job.status === "running"
                ? "running"
                : (parsed.statusLine ?? (job.error ? `error: ${errorPreview(job.error)}` : job.status))
            const output = [
              `[shell task ${id}] ${commandPreview(job.title ?? "", 160)}`.trim(),
              `status: ${status}`,
              ...(parsed.body && status !== "running" ? [tailOf(parsed.body, params.tail_lines ?? 200)] : []),
              ...(status === "running" ? [] : job.output ? [] : [`(no output was captured before the task ended)`]),
            ].join("\n")
            const view = backgroundPreview(output, yield* trunc.limits())
            return {
              title: commandPreview(job.title ?? id, 80),
              metadata: { truncated: view.truncated, task_id: id, status: job.status },
              output: view.output,
            }
          }
          if (!entry || entry.sessionID !== ctx.sessionID) throw new Error(`unknown task: ${id}`)
          const status = !job
            ? "unknown"
            : job.status === "running"
              ? "running"
              : job.status === "cancelled"
                ? "cancelled"
                : job.status === "error"
                  ? `error: ${job.error ? errorPreview(job.error) : "unknown"}`
                  : entry.exit !== undefined
                    ? `exit ${entry.exit}`
                    : "finished"
          const lines = tailOf(entry.buffer, params.tail_lines ?? 200)
          const output = [
            `[shell task ${id}] ${commandPreview(entry.command, 160)}`,
            `status: ${status}`,
            ...(lines.length > 0 ? [lines] : []),
          ].join("\n")
          const view = backgroundPreview(output, yield* trunc.limits())
          return {
            title: commandPreview(entry.command, 80),
            metadata: { truncated: view.truncated, task_id: id, status: job?.status },
            output: view.output,
          }
        }).pipe(Effect.orDie),
    }
  }),
)

export const ShellKillTool = Tool.define(
  "shell_kill",
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const trunc = yield* Truncate.Service
    return {
      description:
        "Stop a background shell task started with run_in_background. The task's session and output are kept; use shell_output to read what it produced.",
      parameters: Schema.Struct({
        task_id: Schema.String.annotate({ description: "Background shell task id" }),
      }),
      execute: (params: { task_id: string }, ctx: Tool.Context) =>
        Effect.gen(function* () {
          // Idempotent (detailed-design §5.3): an already-settled task has no
          // registry entry, but its BackgroundJob snapshot answers — killing a
          // finished task reports what happened instead of erroring.
          const entry = shellTasks.get(params.task_id)
          if (!entry) {
            const job = yield* background.get(params.task_id).pipe(Effect.orElseSucceed(() => undefined))
            if (!job || job.type !== "shell" || job.metadata?.sessionId !== ctx.sessionID) {
              throw new Error(`unknown task: ${params.task_id}`)
            }
            if (job.status === "running") {
              const info = yield* background.cancel(params.task_id, {
                output: cancelSnapshot(params.task_id),
              })
              const finalStatus = info?.status ?? "cancelled"
              const body = splitStatusOutput(info?.output).body
              const tailText = body ? tailOf(body, 50) : ""
              const view = backgroundPreview(
                `[shell task ${params.task_id}] stopped (${finalStatus})${tailText ? `\n${tailText}` : ""}`,
                yield* trunc.limits(),
                1,
              )
              return {
                title: commandPreview(job.title ?? params.task_id, 80),
                metadata: { truncated: view.truncated, task_id: params.task_id, status: finalStatus },
                output: view.output,
              }
            }
            const body = splitStatusOutput(job.output).body
            const tailText = body ? tailOf(body, 50) : ""
            const view = backgroundPreview(
              `[shell task ${params.task_id}] already settled (${job.status})${tailText ? `\n${tailText}` : ""}`,
              yield* trunc.limits(),
              1,
            )
            return {
              title: commandPreview(job.title ?? params.task_id, 80),
              metadata: { truncated: view.truncated, task_id: params.task_id, status: job.status },
              output: view.output,
            }
          }
          if (entry.sessionID !== ctx.sessionID) throw new Error(`unknown task: ${params.task_id}`)
          // R6: the interrupted run fiber never reaches settle, so its buffer
          // would be lost — hand the accumulated output to the cancel snapshot
          // (same `status\nbuffer` shape the natural settle produces) and the
          // follow-up shell_output reads it from the job.
          const info = yield* background.cancel(params.task_id, {
            output: cancelSnapshot(params.task_id),
          })
          const finalStatus = info?.status ?? "cancelled"
          const tailText = tailOf(entry.buffer, 50)
          const label = finalStatus === "cancelled" ? "stopped" : "already settled"
          const view = backgroundPreview(
            `[shell task ${params.task_id}] ${label} (${finalStatus})${tailText ? `\n${tailText}` : ""}`,
            yield* trunc.limits(),
            1,
          )
          return {
            title: commandPreview(entry.command, 80),
            metadata: { truncated: view.truncated, task_id: params.task_id, status: finalStatus },
            output: view.output,
          }
        }).pipe(Effect.orDie),
    }
  }),
)
