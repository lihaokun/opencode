// CI-only diagnostic preload. Not on the default `bunfig.toml` preload list:
// `.github/workflows/test.yml` opts in with `--preload`, so local runs and the
// turbo `test` script are unchanged.
//
// Why: the unit shards failed on CLI-subprocess tests with shapes the
// per-file concurrency cap cannot explain (#117). A serial ACP test hit the
// outer 60s bun deadline before its inner 30s Effect deadline fired, and a
// 60s harness timeout returned after 162s. Both mean the *test process* was
// stalled, not that one child booted slowly. This preload records what the
// runner was doing at those moments:
//
//   - event-loop lag (setInterval drift), sampled every second
//   - direct child processes of the test process (count, cpu, rss, command)
//   - grandchildren (the CLI children's own children: git, bash tools, MCP
//     servers) — the ones that can hold inherited stdio pipes open and stall
//     the harness's process-group shutdown
//   - whole-machine cpu% / rss / available memory / load average
//
// Output: one JSON line per sample in `$OPENCODE_CI_DIAG_DIR/diag-<pid>.jsonl`
// (the workflow creates the dir and uploads it). No-op when the env var is
// unset. Per-test attribution comes from the junit reporter the workflow also
// enables; this file is the time axis to join against (`t` is epoch ms).
//
// No bun:test hooks: in bun 1.4.4 a hook declared with a parameter is treated
// as done-callback style and times out, and neither `this` nor a ctx exposes
// the running test, so hooks bought nothing over the junit reporter.

import { readFileSync } from "node:fs"
import { appendFile, mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const dir = process.env.OPENCODE_CI_DIAG_DIR
if (dir) {
  await mkdir(dir, { recursive: true })
  const out = path.join(dir, `diag-${process.pid}.jsonl`)
  const write = (line: Record<string, unknown>) =>
    appendFile(out, JSON.stringify({ t: Date.now(), ...line }) + "\n").catch(() => {})

  const linux = process.platform === "linux"
  const readMeminfo = () => {
    if (!linux) return {}
    try {
      const txt = readFileSync("/proc/meminfo", "utf8")
      const mb = (key: string) =>
        Math.round(Number((txt.match(new RegExp(`^${key}:\\s+(\\d+)`, "m")) ?? [])[1] ?? 0) / 1024)
      return { memTotalMb: mb("MemTotal"), memAvailMb: mb("MemAvailable") }
    } catch {
      return {}
    }
  }

  type Proc = { pid: number; ppid: number; pcpu: number; rssMb: number; comm: string }
  const parsePs = (stdout: Buffer | undefined): Proc[] =>
    (stdout?.toString() ?? "")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const [pid, ppid, pcpu, rss, ...comm] = line.trim().split(/\s+/)
        return {
          pid: Number(pid),
          ppid: Number(ppid),
          pcpu: Number(pcpu),
          rssMb: Math.round(Number(rss) / 1024),
          comm: comm.join(" "),
        }
      })

  // ps columns: pid ppid pcpu rss comm. rss is KiB. pcpu is the lifetime
  // average, not instantaneous — the lag samples carry the "is it busy now"
  // signal, ps carries "what exists".
  const census = () => {
    if (!linux) return { children: [] as Proc[], grandchildren: [] as Proc[] }
    const children = parsePs(
      Bun.spawnSync(["ps", "-o", "pid=,ppid=,pcpu=,rss=,comm=", "--ppid", String(process.pid)]).stdout,
    ).filter((proc) => proc.comm !== "ps")
    const grandchildren =
      children.length === 0
        ? []
        : parsePs(
            Bun.spawnSync([
              "ps",
              "-o",
              "pid=,ppid=,pcpu=,rss=,comm=",
              ...children.flatMap(() => ["--ppid"]),
              ...children.map((c) => String(c.pid)),
            ]).stdout,
          )
    return { children, grandchildren }
  }

  const machine = () => {
    if (!linux) return {}
    const all = Bun.spawnSync(["ps", "-eo", "pcpu=,rss="])
    let cpu = 0
    let rssMb = 0
    for (const line of all.stdout?.toString() ?? "") {
      if (!/^\s*\d/.test(line)) continue
      const [c, r] = line.trim().split(/\s+/)
      cpu += Number(c)
      rssMb += Number(r) / 1024
    }
    return { machineCpuPct: Math.round(cpu), machineRssMb: Math.round(rssMb) }
  }

  // ---- event loop lag ----
  const PERIOD = 1_000
  let last = Date.now()
  let maxLag = 0
  let sumLag = 0
  let nLag = 0
  const timer = setInterval(() => {
    const now = Date.now()
    const lag = Math.max(0, now - last - PERIOD)
    last = now
    if (lag > maxLag) maxLag = lag
    sumLag += lag
    nLag++
  }, PERIOD)
  timer.unref?.()

  void write({
    type: "runner",
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model,
    totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
    loadAvg: os.loadavg().map((x) => Math.round(x * 100) / 100),
    bun: Bun.version,
    argv: Bun.argv,
  })

  const lagTimer = timer
  const sampler = setInterval(() => {
    const lagMaxMs = maxLag
    const lagAvgMs = nLag ? Math.round(sumLag / nLag) : 0
    const lagSamples = nLag
    maxLag = 0
    sumLag = 0
    nLag = 0
    void write({
      type: "sample",
      lagMaxMs,
      lagAvgMs,
      lagSamples,
      loadAvg: os.loadavg()[0],
      ...census(),
      ...machine(),
      ...readMeminfo(),
    })
  }, PERIOD)
  sampler.unref?.()

  process.on("exit", () => {
    clearInterval(lagTimer)
    clearInterval(sampler)
  })
}
