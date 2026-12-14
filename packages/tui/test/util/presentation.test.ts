import { expect, test } from "bun:test"
import { logo, plainLogo } from "../../src/logo"
import { sessionEpilogue } from "../../src/util/presentation"

test("formats session continuation summary", () => {
  const epilogue = sessionEpilogue({ title: "A session", sessionID: "ses_123" })
  expect(epilogue).toContain("A session")
  expect(epilogue).toContain("fcode -s ses_123")
  expect(epilogue).not.toContain("opencode -s")
  expect(Bun.stripANSI(epilogue).split("\n").slice(0, logo.left.length)).toEqual(plainLogo().map((row) => "  " + row))
})
