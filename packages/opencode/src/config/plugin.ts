import { Glob } from "@opencode-ai/core/util/glob"
import { ConfigPluginV1 } from "@opencode-ai/core/v1/config/plugin"
import { fileURLToPath, pathToFileURL } from "url"
import { isPathPluginSpec, parsePluginSpecifier, resolvePathPluginTarget } from "@/plugin/shared"
import path from "path"
import { uniqueBy } from "remeda"

export type Scope = "global" | "local"

// Origin keeps the original config provenance attached to a spec.
// After multiple config files are merged, callers still need to know which file declared the plugin
// and whether it should behave like a global or project-local plugin.
export type Origin = {
  spec: ConfigPluginV1.Spec
  source: string
  scope: Scope
}

export async function load(dir: string) {
  const plugins: ConfigPluginV1.Spec[] = []

  for (const item of await Glob.scan("{plugin,plugins}/*.{ts,js}", {
    cwd: dir,
    absolute: true,
    dot: true,
    symlink: true,
  })) {
    plugins.push(pathToFileURL(item).href)
  }
  return plugins
}

export function pluginSpecifier(plugin: ConfigPluginV1.Spec): string {
  return Array.isArray(plugin) ? plugin[0] : plugin
}

export function pluginOptions(plugin: ConfigPluginV1.Spec): ConfigPluginV1.Options | undefined {
  return Array.isArray(plugin) ? plugin[1] : undefined
}

// Path-like specs are resolved relative to the config file that declared them so merges later on do not
// accidentally reinterpret `./plugin.ts` relative to some other directory.
export async function resolvePluginSpec(
  plugin: ConfigPluginV1.Spec,
  configFilepath: string,
): Promise<ConfigPluginV1.Spec> {
  const spec = pluginSpecifier(plugin)
  if (!isPathPluginSpec(spec)) return plugin

  const base = path.dirname(configFilepath)
  const file = (() => {
    if (spec.startsWith("file://")) return spec
    if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) return pathToFileURL(spec).href
    return pathToFileURL(path.resolve(base, spec)).href
  })()

  const resolved = await resolvePathPluginTarget(file).catch(() => file)

  if (Array.isArray(plugin)) return [resolved, plugin[1]]
  return resolved
}

// Where a declared plugin lives on disk, for the SDK install gate. The
// `@opencode-ai/plugin` import inside a plugin file resolves from THAT file's
// directory upward, so the gate has to ask "is the plugin file inside this
// config directory" — not "is the declaring config file inside it" (review
// round 2, P1-1/P1-2: the global config is merged under its directory, a
// project-root opencode.json may point into ./.opencode/, and
// OPENCODE_CONFIG_CONTENT is merged with a literal source).
//   - file:// URL: normalized by resolvePluginSpec for every file-backed config.
//   - absolute path: as is.
//   - relative spec: virtual sources (config content, managed preferences,
//     remote configs) resolve against cwd in the loader. A relative spec
//     under a FILE source cannot occur (loadFile → resolvePluginSpec already
//     turned it into a file:// URL); the first version guessed file-vs-dir
//     from `path.extname(source)`, which mis-resolved dotted directories and
//     extensionless files (independent audit R-8). Fail closed: undefined.
//   - npm spec: undefined (needs no local SDK).
export function pluginFilePath(spec: string, source: string): string | undefined {
  if (!isPathPluginSpec(spec)) return undefined
  if (spec.startsWith("file://")) {
    try {
      return fileURLToPath(spec)
    } catch {
      return undefined
    }
  }
  if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) return path.resolve(spec)
  if (source === "OPENCODE_CONFIG_CONTENT" || source.startsWith("mobileconfig:") || /^https?:\/\//.test(source))
    return path.resolve(process.cwd(), spec)
  // Every path-backed config goes through loadFile → resolvePluginSpec, which
  // turns a relative spec into an absolute file:// URL before it reaches an
  // Origin — whether the origin is later merged under a file or a directory
  // source. A relative spec with a plain-path source is therefore a shape the
  // loader would not resolve from this directory either: fail closed.
  return undefined
}

// Comparisons on win32 (and, defensively, on macOS) fold case: NTFS and APFS
// are case-insensitive and the two sides come from different strings (the env
// value / cwd for the dir, the config file's path for the spec), so a case
// difference must not read as "outside" while the plugin still loads
// (independent audit R-9).
const foldCase = (value: string) =>
  process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value

// Preserve the first spelling for npm while comparing normalized paths.
export function installDirectories(directories: string[]) {
  return uniqueBy(directories, (dir) => foldCase(path.resolve(dir)))
}

// True when at least one of `origins` is a plugin file inside `dir`'s subtree.
// Both sides go through path.resolve so a trailing slash on OPENCODE_CONFIG_DIR
// (passed through raw by ConfigPaths.directories) compares equal.
export function pluginFileUnder(dir: string, origins: readonly Origin[]): boolean {
  const root = foldCase(path.resolve(dir))
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  return origins.some((origin) => {
    const file = pluginFilePath(pluginSpecifier(origin.spec), origin.source)
    if (file === undefined) return false
    const resolved = foldCase(path.resolve(file))
    return resolved === root || resolved.startsWith(prefix)
  })
}

// Dedupe on the load identity (package name for npm specs, exact file URL for local specs), but keep the
// full Origin so downstream code still knows which config file won and where follow-up writes should go.
export function deduplicatePluginOrigins(plugins: Origin[]): Origin[] {
  const seen = new Set<string>()
  const list: Origin[] = []

  for (const plugin of plugins.toReversed()) {
    const spec = pluginSpecifier(plugin.spec)
    const name = spec.startsWith("file://") ? spec : parsePluginSpecifier(spec).pkg
    if (seen.has(name)) continue
    seen.add(name)
    list.push(plugin)
  }

  return list.toReversed()
}

export * as ConfigPlugin from "./plugin"
