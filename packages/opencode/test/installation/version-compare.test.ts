import { describe, expect, it } from "bun:test"
import { compareVersion, parseVersion, type ForkVersion } from "../../src/installation/version-compare"

const v = (text: string) => {
  const parsed = parseVersion(text)
  if (!parsed) throw new Error(`fixture not parseable: ${text}`)
  return parsed
}

describe("parseVersion", () => {
  const accept = (text: string, expected: Partial<ForkVersion>) => {
    const parsed = parseVersion(text)
    expect(parsed).toBeDefined()
    expect(parsed).toMatchObject(expected)
  }

  it("parses stable with ordinal", () => {
    accept("v1.18.31-fmv2.1", {
      baseline: { major: 1, minor: 18, patch: 31 },
      generation: 2,
      ordinal: 1,
      channel: "stable",
      betaNumber: 0,
    })
  })

  it("parses stable without ordinal (defaults 0)", () => {
    accept("1.18.31-fmv3", { generation: 3, ordinal: 0, channel: "stable" })
  })

  it("parses beta", () => {
    accept("v1.18.31-fmv3-beta.17", { generation: 3, ordinal: 0, channel: "beta", betaNumber: 17 })
  })

  it("parses beta on an ordinal", () => {
    accept("1.18.31-fmv2.2-beta.1", { generation: 2, ordinal: 2, channel: "beta", betaNumber: 1 })
  })

  // Review P2-2: fork-release.yml accepts -beta.0 (k is (0|[1-9][0-9]*)), so a
  // beta numbered 0 is a beta, not a stable equal to the release it leads to.
  // Independent audit R-16: two-digit beta numbers order numerically, not
  // lexically (beta.10 > beta.9); the random sweep only reaches this pair by
  // chance, so it is also pinned directly.
  it("orders beta numbers numerically across digit widths", () => {
    expect(compareVersion(v("1.18.31-fmv3-beta.10"), v("1.18.31-fmv3-beta.9"))).toBe(1)
    expect(compareVersion(v("1.18.31-fmv3-beta.100"), v("1.18.31-fmv3-beta.99"))).toBe(1)
    expect(compareVersion(v("1.18.31-fmv10"), v("1.18.31-fmv9"))).toBe(1)
  })

  it("parses beta.0 as a beta channel version", () => {
    accept("v1.18.31-fmv3-beta.0", { generation: 3, ordinal: 0, channel: "beta", betaNumber: 0 })
    expect(compareVersion(v("1.18.31-fmv3"), v("1.18.31-fmv3-beta.0"))).toBe(1)
  })

  // Review round 2 (P1-10): no leading zeros anywhere — semver.major used to
  // throw on a baseline the parser still accepted.
  it("rejects leading zeros in every segment", () => {
    for (const bad of [
      "01.18.31-fmv2",
      "1.018.31-fmv2",
      "1.18.031-fmv2",
      "1.18.31-fmv02",
      "1.18.31-fmv2.01",
      "1.18.31-fmv2-beta.01",
    ]) {
      expect(parseVersion(bad)).toBeUndefined()
      expect(parseVersion("v" + bad)).toBeUndefined()
    }
    expect(parseVersion("1.18.31-fmv0")?.generation).toBe(0)
    expect(parseVersion("1.18.31-fmv2.0")?.ordinal).toBe(0)
    expect(parseVersion("1.18.31-fmv2-beta.0")?.betaNumber).toBe(0)
  })

  it("rejects a second leading v", () => {
    expect(parseVersion("vv1.18.31-fmv2.1")).toBeUndefined()
  })

  it("rejects non-fork versions", () => {
    expect(parseVersion("1.18.31")).toBeUndefined()
    expect(parseVersion("1.18.31-beta.1")).toBeUndefined()
  })

  it("rejects pr-build suffixes", () => {
    expect(parseVersion("1.18.31-fmv3-pr59.2")).toBeUndefined()
  })

  it("rejects leading zeros on M and k (fork-release grammar)", () => {
    expect(parseVersion("1.18.31-fmv02")).toBeUndefined()
    expect(parseVersion("1.18.31-fmv2.01")).toBeUndefined()
    expect(parseVersion("1.18.31-fmv2-beta.02")).toBeUndefined()
  })

  it("rejects trailing garbage", () => {
    expect(parseVersion("1.18.31-fmv2.1-x86")).toBeUndefined()
  })

  it("rejects empty and garbage input", () => {
    expect(parseVersion("")).toBeUndefined()
    expect(parseVersion("local")).toBeUndefined()
  })
})

describe("compareVersion", () => {
  it("orders the issue's semver counterexamples correctly", () => {
    expect(compareVersion(v("1.18.31-fmv2.2"), v("1.18.31-fmv2.2-beta.1"))).toBe(1)
    expect(compareVersion(v("1.18.31-fmv10"), v("1.18.31-fmv9"))).toBe(1)
  })

  it("orders ordinals", () => {
    expect(compareVersion(v("1.18.31-fmv2.1"), v("1.18.31-fmv2"))).toBe(1)
    expect(compareVersion(v("1.18.31-fmv2.10"), v("1.18.31-fmv2.9"))).toBe(1)
  })

  it("orders beta numbers within the same ordinal", () => {
    expect(compareVersion(v("1.18.31-fmv2.1-beta.4"), v("1.18.31-fmv2.1-beta.3"))).toBe(1)
  })

  it("orders across baselines", () => {
    expect(compareVersion(v("1.19.0-fmv1"), v("1.18.31-fmv9"))).toBe(1)
    expect(compareVersion(v("1.18.32-fmv1"), v("1.18.31-fmv9"))).toBe(1)
  })

  it("treats identical versions as equal", () => {
    expect(compareVersion(v("v1.18.31-fmv2.1"), v("1.18.31-fmv2.1"))).toBe(0)
  })

  // Deterministic pseudo-random sweep: total-order properties over 2000 pairs.
  // xorshift32 taking the HIGH bits (the low bits of an LCG cycle — the first
  // version's `state % 2` alternated 0,1,0,1…, which locked the channel draw
  // to a single value and made 100 samples contain 0 betas; review round 2,
  // P1-12i). Seeds are varied per sample so the set is not one walk.
  const rand = (seed: number) => {
    let state = seed || 0x9e3779b9
    return (n: number) => {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      state >>>= 0
      return Math.floor(((state >>> 8) / 2 ** 24) * n)
    }
  }
  const randVersion = (next: (n: number) => number): ForkVersion => {
    const beta = next(2) === 0
    return {
      baseline: { major: next(3), minor: next(4), patch: next(5) },
      generation: next(12),
      ordinal: next(12),
      channel: beta ? "beta" : "stable",
      // 0 is a legal beta number (and two-digit ones must be reachable).
      betaNumber: beta ? next(40) : 0,
    }
  }

  it("satisfies total-order properties under a random sweep", () => {
    const next = rand(0x666d) // "fm"
    const samples = Array.from({ length: 100 }, (_, i) => randVersion(rand(0x666d + i * 7919)))

    // Guard against a degenerate generator: the sweep is only meaningful if
    // both channels and the betaNumber edge cases are actually present.
    const betas = samples.filter((x) => x.channel === "beta")
    expect(betas.length).toBeGreaterThanOrEqual(20)
    expect(betas.length).toBeLessThanOrEqual(80)
    expect(new Set(betas.map((x) => x.betaNumber)).size).toBeGreaterThanOrEqual(10)
    expect(betas.some((x) => x.betaNumber === 0)).toBe(true)
    expect(betas.some((x) => x.betaNumber >= 10)).toBe(true)

    let stableOverBeta = 0
    for (let i = 0; i < 2000; i++) {
      const a = samples[next(samples.length)]
      const b = samples[next(samples.length)]
      const c = samples[next(samples.length)]
      const ab = compareVersion(a, b)
      const ba = compareVersion(b, a)
      const bc = compareVersion(b, c)
      const ca = compareVersion(c, a)

      // antisymmetry (Object.is: -0 !== 0 under toBe)
      expect(ab === -ba || (ab === 0 && ba === 0)).toBe(true)
      // transitivity
      if (ab === 1 && bc === 1) expect(ca).toBe(-1)
      if (ab === 0) expect(ba).toBe(0)
      // totality
      expect([-1, 0, 1]).toContain(ab)
    }
    // stability outranks beta number: for a stable sample, EVERY beta of the
    // same (baseline, generation, ordinal) sorts below it — beta.0 included.
    // Derived pairs, not sampled ones: two random samples sharing a full
    // prefix is a ~1/3000 event, which is how the first version of this test
    // asserted the property zero times.
    for (const a of samples) {
      if (a.channel !== "stable") continue
      for (const betaNumber of [0, 1, 7, 39]) {
        expect(compareVersion(a, { ...a, channel: "beta", betaNumber })).toBe(1)
        stableOverBeta++
      }
    }
    expect(stableOverBeta).toBeGreaterThan(0)
  })
})
