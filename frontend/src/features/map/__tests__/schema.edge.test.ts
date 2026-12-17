import { describe, expect, it } from "vitest"
import * as v from "valibot"
import { mapSearchSchema } from "@/features/map/schema"

describe("mapSearchSchema finite numeric validation", () => {
  it.each([
    ["z", mapSearchSchema.entries.z.wrapped],
    ["lat", mapSearchSchema.entries.lat.wrapped],
    ["lng", mapSearchSchema.entries.lng.wrapped],
    ["p", mapSearchSchema.entries.p.wrapped],
    ["b", mapSearchSchema.entries.b.wrapped],
  ] as const)(
    "reports an explicit finite-number issue on unwrapped %s field for non-finite values",
    (_fieldName, fieldSchema) => {
      for (const nonFinite of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "Infinity"]) {
        const result = v.safeParse(fieldSchema, nonFinite)
        expect(result.success).toBe(false)
        if (!result.success) {
          expect(result.issues.map((issue) => issue.message)).toContain("must be finite")
        }
      }
    }
  )

  it("still degrades non-finite values to undefined at the top-level search schema", () => {
    const parsed = v.parse(mapSearchSchema, {
      z: Number.POSITIVE_INFINITY,
      lat: Number.NEGATIVE_INFINITY,
      lng: "Infinity",
      p: "-Infinity",
      b: Number.POSITIVE_INFINITY,
    })

    expect(parsed).toEqual({
      z: undefined,
      lat: undefined,
      lng: undefined,
      p: undefined,
      b: undefined,
    })
  })
})
