// CI-only diagnostic preload. Not on the default `bunfig.toml` preload list:
// `.github/workflows/test.yml` opts in with `--preload`, so local runs and the
// turbo `test` script are unchanged.
//
// Why: the unit shards went red on CLI-subprocess tests with shapes the
// per-file concurrency cap could not explain (#117). The trace this preload
// produced showed, in every shard, one event-loop stall of 53-94s with the
// process at ~105% CPU; the CPU profile written at the end of such a stall
// identified it as npm's audit (metavuln-calculator semver matching) inside
// the config loader's fork-detached `npm install @opencode-ai/plugin`, which
// every fresh config dir triggers. Audit is now off in test/preload.ts; this
// preload stays as the tripwire so a regression shows up as a profile instead
// of as rotating 30s timeouts.
//
//   - event-loop lag (setInterval drift), sampled every second
//   - /proc/stat jiffy deltas (idle/iowait/steal) and the parent's own utime/stime/state
//   - direct children and grandchildren of the test process (pid/ppid/pcpu/rss/comm)
//   - a CPU profile of the parent, written whenever a >=10s loop gap is observed
//
// Output: `$OPENCODE_CI_DIAG_DIR/diag-<pid>.jsonl` plus `parent-stall-*.cpuprofile`.
// No-op when the env var is unset.

import inspector from "node:inspector"
import { readFileSync, writeFileSync } from "node:fs"
import { appendFile, mkdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const dir = process.env.OPENCODE_CI_DIAG_DIR
if (dir) {
  await mkdir(dir, { recursive: true })
  const out = path.join(dir, `diag-${process.pid}.jsonl`)
  const write = (line: Record<string, unknown>) =>
    appendFile(out, JSON.stringify({ t: Date.now(), mono: Math.round(performance.now()), ...line }) + "\n").catch(
      () => {},
    )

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
  const childStat = (pid: number) => {
    try {
      const txt = readFileSync(`/proc/${pid}/stat`, "utf8")
      const close = txt.lastIndexOf(")")
      const f = txt.slice(close + 2).split(" ")
      return { utime: Number(f[11]), stime: Number(f[12]), state: f[0] }
    } catch {
      return { utime: 0, stime: 0, state: "?" }
    }
  }
  const census = () => {
    if (!linux) return { children: [] as Proc[], grandchildren: [] as Proc[] }
    const t0 = performance.now()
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
    const psMs = Math.round(performance.now() - t0)
    for (const c of children) Object.assign(c, childStat(c.pid))
    return { children, grandchildren, psMs }
  }

  // /proc/stat jiffies (user nice system idle iowait irq softirq steal guest guest_nice)
  // and the parent's own /proc/self/stat: utime stime state. Returned as deltas
  // since the previous sample so "busy vs blocked vs stolen" is readable.
  const CLK = 100
  const readStat = () => {
    if (!linux) return {}
    try {
      const cpu = readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number)
      const self = readFileSync("/proc/self/stat", "utf8")
      const close = self.lastIndexOf(")")
      const fields = self.slice(close + 2).split(" ")
      return {
        cpuUser: cpu[0],
        cpuNice: cpu[1],
        cpuSystem: cpu[2],
        cpuIdle: cpu[3],
        cpuIowait: cpu[4],
        cpuIrq: cpu[5],
        cpuSoftirq: cpu[6],
        cpuSteal: cpu[7],
        selfUtime: Number(fields[11]),
        selfStime: Number(fields[12]),
        selfState: fields[0],
      }
    } catch {
      return {}
    }
  }
  let prevStat = readStat() as Record<string, number | string>
  const machine = () => {
    if (!linux) return {}
    const cur = readStat() as Record<string, number | string>
    const d: Record<string, number | string> = {}
    for (const k of Object.keys(cur)) {
      if (typeof cur[k] === "number" && typeof prevStat[k] === "number")
        d[k + "Delta"] = (cur[k] as number) - (prevStat[k] as number)
    }
    d.selfState = cur.selfState
    prevStat = cur
    return d
  }

  // ---- event loop lag ----
  const PERIOD = 1_000
  let last = performance.now()
  let maxLag = 0
  let sumLag = 0
  let nLag = 0
  const timer = setInterval(() => {
    const now = Date.now()
    // `performance.now()` is monotonic; Date.now() is not (seen jumping ~40 min
    // on a Hyper-V runner for a single sample). Use the monotonic clock for lag.
    const mono = performance.now()
    const lag = Math.round(Math.max(0, mono - last - PERIOD))
    last = mono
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

  // CPU profile of the parent across the stall. The sampler is the only code
  // that runs when the loop is blocked, so "a gap just happened" is exactly
  // the moment to stop a profile that was started before it.
  const profile = (() => {
    const session = new inspector.Session()
    session.connect()
    const post = (method: string, params?: object) =>
      new Promise<unknown>((resolve) => session.post(method, params ?? {}, () => resolve(undefined)))
    let n = 0
    return {
      start: () =>
        post("Profiler.enable")
          .then(() => post("Profiler.setSamplingInterval", { interval: 5000 }))
          .then(() => post("Profiler.start")),
      stop: async () => {
        const result = (await new Promise<{ profile?: unknown }>((resolve) =>
          session.post("Profiler.stop", (_, p) => resolve(p)),
        )) as {
          profile?: unknown
        }
        if (!result.profile) return ""
        const file = path.join(dir, `parent-stall-${process.pid}-${++n}.cpuprofile`)
        writeFileSync(file, JSON.stringify(result.profile))
        return file
      },
    }
  })()
  void profile.start()

  const lagTimer = timer
  const sampler = setInterval(() => {
    const lagMaxMs = maxLag
    if (lagMaxMs >= 10_000) void profile.stop().then(() => profile.start())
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
