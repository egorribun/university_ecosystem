import { describe, expect, it, vi } from "vitest"
import {
  formatCampusDate,
  formatCampusDateTime,
  getCampusClockParts,
  getCampusDateKey,
  getCampusDateRangeKeys,
  getCampusRelativeDay,
  getCampusToday,
  shiftCampusDateKey,
} from "@/utils/campusTimezone"

describe("campus timezone calendar behavior", () => {
  it("uses the configured campus date across a browser-zone midnight boundary", () => {
    const instant = "2026-10-12T01:30:00.000Z"

    expect(getCampusDateKey(instant, "America/Los_Angeles")).toBe("2026-10-11")
    expect(getCampusDateKey(instant, "Europe/Istanbul")).toBe("2026-10-12")
    expect(getCampusDateKey(instant, null)).toBeNull()
  })

  it("returns null instead of throwing for an invalid timezone", () => {
    expect(getCampusDateKey(new Date("2026-06-15T12:00:00Z"), "Invalid/Zone")).toBeNull()
  })

  it("formats event instants in the configured zone and refuses an absent zone", () => {
    const instant = "2026-06-15T18:00:00.000Z"
    const options = { hour: "2-digit", minute: "2-digit", hour12: false } as const

    expect(formatCampusDate(instant, options, "en-US", "America/Los_Angeles")).toBe("11:00")
    expect(formatCampusDate(instant, options, "en-US", "Europe/Istanbul")).toBe("21:00")
    expect(formatCampusDate(instant, options, "en-US", null)).toBe("")
  })

  it("produces half-open campus calendar ranges without assuming 24-hour DST days", () => {
    const springForwardDay = new Date("2026-03-08T12:00:00.000Z")

    expect(getCampusDateRangeKeys("today", springForwardDay, "America/New_York")).toEqual([
      "2026-03-08",
      "2026-03-09",
    ])
    expect(getCampusDateRangeKeys("week", springForwardDay, "America/New_York")).toEqual([
      "2026-03-02",
      "2026-03-09",
    ])
    expect(getCampusDateRangeKeys("month", springForwardDay, "America/New_York")).toEqual([
      "2026-03-01",
      "2026-04-01",
    ])
    expect(getCampusDateRangeKeys("today", springForwardDay, null)).toBeNull()
    expect(shiftCampusDateKey("2026-03-08", 1)).toBe("2026-03-09")
  })

  it("has no campus date range when no range is selected", () => {
    expect(getCampusDateRangeKeys("", new Date("2026-03-08T12:00:00.000Z"), "UTC")).toBeNull()
  })

  it("starts a Sunday campus week on the preceding Monday", () => {
    expect(
      getCampusDateRangeKeys("week", new Date("2026-10-11T12:00:00.000Z"), "Europe/Istanbul")
    ).toEqual(["2026-10-05", "2026-10-12"])
  })

  it("starts a non-Sunday campus week on the preceding Monday", () => {
    expect(
      getCampusDateRangeKeys("week", new Date("2026-10-15T12:00:00.000Z"), "Europe/Istanbul")
    ).toEqual(["2026-10-12", "2026-10-19"])
  })
})

describe("campus clock parts", () => {
  const instant = "2026-10-18T21:30:45.000Z"

  it("returns the campus Gregorian date and h23 clock including seconds", () => {
    expect(getCampusClockParts(instant, "UTC")).toEqual({
      dateKey: "2026-10-18",
      weekday: 0,
      hour: 21,
      minute: 30,
      second: 45,
    })
    expect(getCampusClockParts(instant, "Europe/Moscow")).toEqual({
      dateKey: "2026-10-19",
      weekday: 1,
      hour: 0,
      minute: 30,
      second: 45,
    })
  })

  it("zero-pads a single-digit month and day in the date key", () => {
    expect(getCampusClockParts(new Date("2026-03-05T10:00:00Z"), "UTC")).toMatchObject({
      dateKey: "2026-03-05",
      weekday: 4,
    })
  })

  it("preserves quarter-hour timezone offsets", () => {
    expect(getCampusClockParts(instant, "Asia/Kathmandu")).toEqual({
      dateKey: "2026-10-19",
      weekday: 1,
      hour: 3,
      minute: 15,
      second: 45,
    })
  })

  it("reuses a clock formatter without retaining invalid or older timezones", () => {
    const formatter = vi.spyOn(Intl, "DateTimeFormat")
    try {
      expect(getCampusClockParts(instant, "Australia/Adelaide")?.hour).toBe(8)
      expect(getCampusClockParts(instant, "Australia/Adelaide")?.minute).toBe(0)
      expect(formatter).toHaveBeenCalledTimes(1)

      expect(getCampusClockParts(instant, "Invalid/Timezone")).toBeNull()
      expect(getCampusClockParts(instant, "Australia/Adelaide")?.hour).toBe(8)
      expect(formatter).toHaveBeenCalledTimes(2)

      expect(getCampusClockParts(instant, "Asia/Kathmandu")?.hour).toBe(3)
      expect(getCampusClockParts(instant, "Asia/Kathmandu")?.minute).toBe(15)
      expect(formatter).toHaveBeenCalledTimes(3)
      expect(getCampusClockParts(instant, "Australia/Adelaide")?.hour).toBe(8)
      expect(formatter).toHaveBeenCalledTimes(4)
    } finally {
      formatter.mockRestore()
    }
  })

  it("returns null without a usable timezone or instant", () => {
    expect(getCampusClockParts(instant, null)).toBeNull()
    expect(getCampusClockParts("not a date", "Europe/Moscow")).toBeNull()
    expect(getCampusClockParts(instant, "Invalid/Timezone")).toBeNull()
  })
})

describe("campus today for local-field month grids", () => {
  it("returns a local midnight on the campus calendar date across browser midnight", () => {
    const instant = new Date("2026-12-01T22:37:00.000Z")

    for (const [timeZone, day] of [
      ["UTC", 1],
      ["Europe/Moscow", 2],
      ["America/Los_Angeles", 1],
    ] as const) {
      const today = getCampusToday(instant, timeZone)
      expect([today.getFullYear(), today.getMonth(), today.getDate()]).toEqual([2026, 11, day])
      expect([today.getHours(), today.getMinutes(), today.getSeconds()]).toEqual([0, 0, 0])
    }
  })

  it("keeps the instant itself while the campus zone is unknown or unusable", () => {
    const instant = new Date("2026-12-01T22:37:00.000Z")

    expect(getCampusToday(instant, null)).toBe(instant)
    expect(getCampusToday(instant, "Invalid/Timezone")).toBe(instant)
    expect(getCampusToday("2026-12-01T22:37:00.000Z", null).getTime()).toBe(instant.getTime())
  })
})

describe("campus long date and time", () => {
  // Formerly utils/date getMoscowDate: the same long format, in the given zone.
  it("renders the long date and time in the given zone regardless of the host zone", () => {
    const moscow = formatCampusDateTime("2024-06-15T12:00:00Z", "en-US", "Europe/Moscow")
    expect(moscow).toContain("June 15, 2024")
    // The English version reads the 24-hour clock too (owner decision 174).
    expect(moscow).toMatch(/at 15:00$/u)

    const utc = formatCampusDateTime("2024-06-15T12:00:00Z", "en-US", "UTC")
    expect(utc).toContain("June 15, 2024")
    expect(utc).toMatch(/at 12:00$/u)
  })

  it("writes the hour after midnight as 00 on the English 24-hour clock", () => {
    expect(formatCampusDateTime("2024-06-15T00:05:00Z", "en-US", "UTC")).toMatch(/at 00:05$/u)
  })

  it("renders Russian month names and a 24-hour time for the ru-RU locale", () => {
    const result = formatCampusDateTime("2024-06-15T12:00:00Z", "ru-RU", "Europe/Moscow")
    expect(result).toContain("15 июня 2024")
    expect(result).toContain("15:00")
    expect(result).not.toMatch(/June|PM/u)
  })

  it("puts an instant near midnight on the campus calendar day", () => {
    const instant = "2026-12-01T23:46:00.000Z"
    expect(formatCampusDateTime(instant, "ru-RU", "UTC")).toBe("1 декабря 2026 г. в 23:46")
    expect(formatCampusDateTime(instant, "ru-RU", "Europe/Moscow")).toBe(
      "2 декабря 2026 г. в 02:46"
    )
  })

  it("renders nothing without a zone or a valid instant", () => {
    expect(formatCampusDateTime("2024-06-15T12:00:00Z", "en-US", null)).toBe("")
    expect(formatCampusDateTime("not a date", "en-US", "UTC")).toBe("")
  })
})

describe("campus relative day", () => {
  const now = "2026-12-01T23:46:00.000Z"

  it("labels today and yesterday by the calendar of the given zone", () => {
    // 1 Dec 00:30 UTC is today in UTC; in Moscow (UTC+3) "now" is already 2 Dec.
    expect(getCampusRelativeDay("2026-12-01T00:30:00.000Z", now, "UTC")).toBe("today")
    expect(getCampusRelativeDay("2026-12-01T00:30:00.000Z", now, "Europe/Moscow")).toBe("yesterday")
    expect(getCampusRelativeDay("2026-11-30T12:00:00.000Z", now, "UTC")).toBe("yesterday")
    expect(getCampusRelativeDay("2026-11-30T12:00:00.000Z", now, "Europe/Moscow")).toBeNull()
  })

  it("uses calendar days, not 24-hour spans, across a DST change", () => {
    // New York springs forward on 8 March 2026: that calendar day has 23 hours.
    const mondayMorning = "2026-03-09T04:30:00.000Z" // 00:30 EDT on Monday
    expect(
      getCampusRelativeDay("2026-03-08T05:30:00.000Z", mondayMorning, "America/New_York")
    ).toBe("yesterday")
    expect(
      getCampusRelativeDay("2026-03-07T23:30:00.000Z", mondayMorning, "America/New_York")
    ).toBeNull()
  })

  it("returns null without a zone or a valid instant", () => {
    expect(getCampusRelativeDay(now, now, null)).toBeNull()
    expect(getCampusRelativeDay("not a date", now, "UTC")).toBeNull()
    expect(getCampusRelativeDay(now, "not a date", "UTC")).toBeNull()
  })
})
