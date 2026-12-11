import { describe, expect, test } from "bun:test"
import { resolveNetworkOptionsNoConfig } from "../../src/cli/network"

// Independent audit R-15: the P1-4 regression (mDNS default stuck on the old
// name) lived in the yargs default → resolver → listen chain, and the only
// mDNS test called Server.listen directly — nothing exercised the resolver.
// hasArg() reads process.argv, so each case sets argv the way yargs would.

const originalArgv = process.argv
const withArgv = (args: string[], run: () => void) => {
  process.argv = [...originalArgv.slice(0, 2), ...args]
  try {
    run()
  } finally {
    process.argv = originalArgv
  }
}

// yargs fills every option that has a default; "mdns-domain" has none any
// more, so yargs leaves it undefined when absent. The cases below spell out
// the keys the resolver reads and let the rest take these values.
type Args = Parameters<typeof resolveNetworkOptionsNoConfig>[0]
const args = (overrides: Partial<Args>): Args => ({
  port: 0,
  hostname: "127.0.0.1",
  mdns: false,
  "mdns-domain": undefined,
  cors: [],
  ...overrides,
})
const config = (mdnsDomain: string) =>
  ({ server: { mdnsDomain } }) as Parameters<typeof resolveNetworkOptionsNoConfig>[1]

describe("resolveNetworkOptionsNoConfig — mdns domain", () => {
  test("no flag and no config: undefined, so server/mdns.ts's own default applies", () => {
    withArgv(["serve", "--mdns"], () => {
      const resolved = resolveNetworkOptionsNoConfig(args({ mdns: true }), undefined)
      expect(resolved.mdnsDomain).toBeUndefined()
    })
  })

  test("an explicit flag wins over the config file", () => {
    withArgv(["serve", "--mdns", "--mdns-domain", "studio.lan"], () => {
      const resolved = resolveNetworkOptionsNoConfig(
        args({ mdns: true, "mdns-domain": "studio.lan" }),
        config("cfg.lan"),
      )
      expect(resolved.mdnsDomain).toBe("studio.lan")
    })
  })

  test("config file value is used when the flag is absent", () => {
    withArgv(["serve", "--mdns"], () => {
      const resolved = resolveNetworkOptionsNoConfig(args({ mdns: true }), config("cfg.lan"))
      expect(resolved.mdnsDomain).toBe("cfg.lan")
    })
  })

  test("an explicitly empty flag counts as unset (L3)", () => {
    withArgv(["serve", "--mdns", "--mdns-domain", ""], () => {
      const resolved = resolveNetworkOptionsNoConfig(args({ mdns: true, "mdns-domain": "" }), undefined)
      expect(resolved.mdnsDomain).toBeUndefined()
    })
  })
})
