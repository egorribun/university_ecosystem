import * as v from "valibot"
import { describe, expect, it } from "vitest"
import { scheduleSearchSchema } from "../schema"

describe("scheduleSearchSchema (FE-CORE-006)", () => {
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
})
