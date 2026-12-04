// Fork release version grammar and comparison.
//
// A fork release tag is `v?<baseline>-fmv<N>[.<M>][-beta.<k>]` where baseline
// is an upstream semver and every number follows the fork-release validation
// regex (fork-release.yml): `(0|[1-9][0-9]*)` — no leading zeros anywhere
// (2026-12-04, review round 2 P1-10: the workflow used to allow them in the
// baseline and the generation, which let a tag semver.major() throws on reach
// getReleaseType). This module mirrors that grammar and compares versions with a
// lexicographic total order over (baseline, generation, ordinal, stability,
// beta number) — semver's own ordering is wrong for this scheme (it ranks
// 1.18.31-fmv9 above 1.18.31-fmv10 and fmv2.2-beta.1 above fmv2.2).

// Mirrors the fork-release tag regex: no leading zeros in any segment.
const NUM = String.raw`(?:0|[1-9][0-9]*)`
const BASELINE = String.raw`${NUM}\.${NUM}\.${NUM}`
const FORK_TAG = new RegExp(String.raw`^(${BASELINE})-fmv(${NUM})(?:\.(${NUM}))?(?:-beta\.(${NUM}))?$`)

export interface ForkVersion {
  baseline: { major: number; minor: number; patch: number }
  generation: number
  ordinal: number
  channel: "stable" | "beta"
  betaNumber: number
}

export function parseVersion(text: string): ForkVersion | undefined {
  const match = FORK_TAG.exec(text.replace(/^v/, ""))
  if (!match) return undefined
  // Groups: 1 = baseline, 2 = N, 3 = M, 4 = k.
  const baseline = match[1].split(".").map(Number)
  const generation = Number(match[2])
  const ordinal = match[3] ? Number(match[3]) : 0
  const betaNumber = match[4] ? Number(match[4]) : 0
  return {
    baseline: { major: baseline[0], minor: baseline[1], patch: baseline[2] },
    generation,
    ordinal,
    channel: match[4] !== undefined ? "beta" : "stable",
    betaNumber,
  }
}

const cmp = (a: number, b: number): -1 | 0 | 1 => (a < b ? -1 : a > b ? 1 : 0)

export function compareVersion(a: ForkVersion, b: ForkVersion): -1 | 0 | 1 {
  const levels: number[][] = [
    [a.baseline.major, b.baseline.major],
    [a.baseline.minor, b.baseline.minor],
    [a.baseline.patch, b.baseline.patch],
    [a.generation, b.generation],
    [a.ordinal, b.ordinal],
    // Stability outranks the beta number: 1.18.31-fmv2.2 > 1.18.31-fmv2.2-beta.9.
    [a.channel === "beta" ? 0 : 1, b.channel === "beta" ? 0 : 1],
    [a.betaNumber, b.betaNumber],
  ]
  for (const [x, y] of levels) {
    const order = cmp(x, y)
    if (order !== 0) return order
  }
  return 0
}
