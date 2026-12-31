// schema & 16-vector verification for SessionTreeActivityEvent.Activity
import { describe, expect, test } from "bun:test"
import { isDeepStrictEqual } from "node:util"
import path from "node:path"
import { Option, Schema } from "effect"
import { EventManifest } from "../src/event-manifest"
import { SessionTreeActivityEvent } from "../src/session-tree-activity-event"

const fixturePath = path.resolve(
  import.meta.dir,
  "../../../docs/audits/tree-activity-1-quiescence/session-tree-activity-event.schema.json",
)

type VectorFixture = {
  readonly dialect: string
  readonly schema: Record<string, unknown>
  readonly testVectors: {
    readonly valid: ReadonlyArray<{ readonly id: string; readonly value: unknown }>
    readonly invalid: ReadonlyArray<{ readonly id: string; readonly value: unknown }>
  }
}

describe("SessionTreeActivityEvent.Activity schema", () => {
  test("matches Draft 2020-12 JSON Schema fixture and validates all 16 vectors", async () => {
    const fixture = (await Bun.file(fixturePath).json()) as VectorFixture
    const generated = Schema.toJsonSchemaDocument(SessionTreeActivityEvent.Activity.data)

    expect(String(generated.dialect)).toBe(fixture.dialect)
    expect(isDeepStrictEqual(generated.schema, fixture.schema)).toBe(true)
    expect(EventManifest.ServerDefinitions.length).toBe(58)

    const decode = Schema.decodeUnknownOption(SessionTreeActivityEvent.Activity.data)
    const encode = Schema.encodeSync(SessionTreeActivityEvent.Activity.data)

    for (const vec of fixture.testVectors.valid) {
      const decoded = decode(vec.value, { onExcessProperty: "error" })
      expect(Option.isSome(decoded), `expected valid vector ${vec.id}`).toBe(true)
      if (Option.isSome(decoded)) {
        const roundtrip = encode(decoded.value)
        expect(roundtrip).toEqual(vec.value as typeof roundtrip)
        if (!("messageID" in (vec.value as Record<string, unknown>))) {
          expect("messageID" in roundtrip).toBe(false)
        }
      }
    }

    for (const vec of fixture.testVectors.invalid) {
      const decoded = decode(vec.value, { onExcessProperty: "error" })
      expect(Option.isNone(decoded), `expected invalid vector ${vec.id}`).toBe(true)
    }
  })
})
