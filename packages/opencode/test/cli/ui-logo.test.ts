import { expect, test } from "bun:test"
import { EOL } from "node:os"
import { plainLogo } from "../../src/cli/logo"
import { UI } from "../../src/cli/ui"

for (const tty of [false, true]) {
  test(`UI.logo renders the shared fcode wordmark (TTY ${tty})`, () => {
    const streams = [process.stdout, process.stderr].map((stream) => ({
      stream,
      descriptor: Object.getOwnPropertyDescriptor(stream, "isTTY"),
    }))
    try {
      for (const item of streams) Object.defineProperty(item.stream, "isTTY", { configurable: true, value: tty })
      const output = UI.logo()
      expect(output.includes("\x1b[")).toBe(tty)
      const rows = Bun.stripANSI(output).split(EOL)
      expect(rows).toEqual(plainLogo())
      expect(rows.map((row) => Bun.stringWidth(row))).toEqual([24, 24, 24, 24])
      expect(output).not.toContain("█▀▀█ █▀▀█ █▀▀█ █▀▀▄")
      expect(Bun.stripANSI(UI.logo("  "))).toBe(
        plainLogo()
          .map((row) => "  " + row)
          .join(EOL),
      )
    } finally {
      for (const item of streams) {
        if (item.descriptor) {
          Object.defineProperty(item.stream, "isTTY", item.descriptor)
          continue
        }
        Reflect.deleteProperty(item.stream, "isTTY")
      }
    }
  })
}
