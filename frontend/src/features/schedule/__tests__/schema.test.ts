import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { scheduleSearchSchema } from "../schema"

describe("scheduleSearchSchema", () => {
  it("accepts integer numbers and numeric integer strings", () => {
    expect(v.parse(scheduleSearchSchema, { w: 2 })).toEqual({ w: 2 })
    expect(v.parse(scheduleSearchSchema, { w: -1 })).toEqual({ w: -1 })
    expect(v.parse(scheduleSearchSchema, { w: "3" })).toEqual({ w: 3 })
    expect(v.parse(scheduleSearchSchema, { w: "-2" })).toEqual({ w: -2 })
    expect(v.parse(scheduleSearchSchema, {})).toEqual({ w: undefined })
  })

  it.each(["abc", "1.5", "", true, 1.5, null, Number.NaN, Number.POSITIVE_INFINITY])(
    "falls back to undefined instead of throwing ValiError for invalid w=%p",
    (invalidValue) => {
      expect(v.parse(scheduleSearchSchema, { w: invalidValue })).toEqual({ w: undefined })
    }
  )

  it("accepts multi-digit positive and negative integer strings", () => {
    expect(v.parse(scheduleSearchSchema, { w: "12" })).toEqual({ w: 12 })
    expect(v.parse(scheduleSearchSchema, { w: "-10" })).toEqual({ w: -10 })
    expect(v.parse(scheduleSearchSchema, { w: "100" })).toEqual({ w: 100 })
  })

  it("falls back to undefined for out-of-range integer offsets while accepting valid ones", () => {
    for (const invalidValue of [999999999, -999999999, "999999999", "-999999999"]) {
      expect(v.parse(scheduleSearchSchema, { w: invalidValue })).toEqual({ w: undefined })
    }
    expect(v.parse(scheduleSearchSchema, { w: 2 })).toEqual({ w: 2 })
    expect(v.parse(scheduleSearchSchema, { w: "-3" })).toEqual({ w: -3 })
  })
})
