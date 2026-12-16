import { expect, test } from "bun:test"
import { glyphs, logo, plainLogo } from "../src/logo"

test("fcode has a four-column f and a nineteen-column code on every row", () => {
  expect(glyphs).toBe(logo)
  expect(logo.left).toEqual(["    ", "█▀▀▀", "█^^ ", "▀   "])
  expect(logo.left.map((row) => row.length)).toEqual([4, 4, 4, 4])
  expect(logo.right.map((row) => row.length)).toEqual([19, 19, 19, 19])
  expect(plainLogo()).toEqual([
    "                  ▄     ",
    "█▀▀▀ █▀▀▀ █▀▀█ █▀▀█ █▀▀█",
    "█▀▀  █    █  █ █  █ █▀▀▀",
    "▀    ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
  ])
  expect(plainLogo().map((row) => Bun.stringWidth(row))).toEqual([24, 24, 24, 24])
})
