import { describe, expect, it } from "vitest"
import {
  getCampusClockParts,
  getCampusDateKey,
  getCampusDateRangeKeys,
  shiftCampusDateKey,
} from "../campusTimezone"

describe("campusTimezone edge cases", () => {
  it("zero-pads sub-four-digit years across clock, date key, shift, and month range helpers", () => {
    const earlyInstant = new Date("0500-06-15T12:30:45.000Z")

    expect(getCampusClockParts(earlyInstant, "UTC")).toEqual({
      dateKey: "0500-06-15",
      weekday: 2,
      hour: 12,
      minute: 30,
      second: 45,
    })
    expect(getCampusDateKey(earlyInstant, "UTC")).toBe("0500-06-15")
    expect(shiftCampusDateKey("0500-06-15", 1)).toBe("0500-06-16")
    expect(getCampusDateRangeKeys("month", earlyInstant, "UTC")).toEqual([
      "0500-06-01",
      "0500-07-01",
    ])
  })

  it("rolls the month range end date over into the next year in December", () => {
    expect(getCampusDateRangeKeys("month", new Date("2026-12-15T12:00:00Z"), "UTC")).toEqual([
      "2026-12-01",
      "2027-01-01",
    ])
  })
})
