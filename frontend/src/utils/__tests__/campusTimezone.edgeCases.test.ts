import { afterEach, describe, expect, it, vi } from "vitest"

import {
  getCampusClockParts,
  getCampusDateKey,
  getCampusDateRangeKeys,
  shiftCampusDateKey,
} from "../campusTimezone"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("campusTimezone edge cases", () => {
  it("constructs the date-part formatter with explicit Gregorian and Latin options", () => {
    const instant = "2026-06-15T12:00:00.000Z"
    // Ensure cache does not already hold Pacific/Auckland before spying.
    getCampusDateKey(instant, "UTC")

    const formatterSpy = vi.spyOn(Intl, "DateTimeFormat")
    expect(getCampusDateKey(instant, "Pacific/Auckland")).toBe("2026-06-16")

    expect(formatterSpy).toHaveBeenCalledWith(
      "en-CA",
      expect.objectContaining({
        calendar: "gregory",
        day: "2-digit",
        month: "2-digit",
        numberingSystem: "latn",
        year: "numeric",
        timeZone: "Pacific/Auckland",
      })
    )
  })

  it("extracts year by part type even when formatToParts does not place year first", () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts").mockReturnValue([
      { type: "day", value: "15" },
      { type: "literal", value: "/" },
      { type: "month", value: "06" },
      { type: "literal", value: "/" },
      { type: "year", value: "2026" },
    ])

    expect(getCampusDateKey("2026-06-15T12:00:00.000Z", "UTC")).toBe("2026-06-15")
  })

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
})
