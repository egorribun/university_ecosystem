import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  pad,
  fmtTime,
  nowParity,
  calendarWeekStart,
  offsetWeekStart,
  weekOffsetOfDate,
  isValidWeekOffset,
} from "../scheduleUtils"

// ---------------------------------------------------------------------------
// pad
// ---------------------------------------------------------------------------
describe("pad", () => {
  it("pads a single digit with a leading zero", () => {
    expect(pad(5)).toBe("05")
  })

  it("does not pad a two-digit number", () => {
    expect(pad(12)).toBe("12")
  })

  it("pads zero", () => {
    expect(pad(0)).toBe("00")
  })

  it("does not pad numbers with more than 2 digits", () => {
    expect(pad(100)).toBe("100")
  })
})

// ---------------------------------------------------------------------------
// fmtTime
// ---------------------------------------------------------------------------
describe("fmtTime", () => {
  it("returns empty string for undefined", () => {
    expect(fmtTime(undefined)).toBe("")
  })

  it("returns empty string for empty string", () => {
    expect(fmtTime("")).toBe("")
  })

  it("slices HH:MM from a full ISO-style datetime (e.g. '2025-06-15T14:30:00')", () => {
    // length >= 16 and s[10] === 'T' → slice(11,16)
    expect(fmtTime("2025-06-15T14:30:00")).toBe("14:30")
    expect(fmtTime("2025-06-15T08:05:00Z")).toBe("08:05")
  })

  it("slices first 5 chars for plain HH:MM strings", () => {
    expect(fmtTime("14:30")).toBe("14:30")
    expect(fmtTime("08:05")).toBe("08:05")
  })

  it("slices first 5 chars for HH:MM:SS strings", () => {
    expect(fmtTime("09:00:00")).toBe("09:00")
  })

  it("takes the time from a datetime exactly as long as YYYY-MM-DDTHH:MM", () => {
    expect(fmtTime("2025-06-15T14:30")).toBe("14:30")
  })

  it("only reads the time part when the 11th character is the ISO 'T' separator", () => {
    // A 16+ character value without the separator is treated as a plain time.
    expect(fmtTime("14:30:00.000000Z")).toBe("14:30")
  })

  it("does not read a time part from a truncated datetime", () => {
    expect(fmtTime("2025-06-15T14")).toBe("2025-")
  })

  it("returns correct value for midnight", () => {
    expect(fmtTime("00:00")).toBe("00:00")
    expect(fmtTime("2025-01-01T00:00:00")).toBe("00:00")
  })
})

// ---------------------------------------------------------------------------
// nowParity
// ---------------------------------------------------------------------------
describe("nowParity", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("returns 'odd' or 'even' (string union)", () => {
    vi.setSystemTime(new Date(2025, 0, 1)) // Jan 1, 2025
    const result = nowParity()
    expect(["odd", "even"]).toContain(result)
  })

  it("returns consistent result for the same date (deterministic)", () => {
    vi.setSystemTime(new Date(2025, 0, 6)) // Jan 6, 2025 (week 2 → even)
    const first = nowParity()
    const second = nowParity()
    expect(first).toBe(second)
  })

  it("returns 'odd' for week 1 of the year", () => {
    // January 1, 2025 → week 1 → odd
    vi.setSystemTime(new Date(2025, 0, 1, 12, 0, 0))
    expect(nowParity()).toBe("odd")
  })

  it("returns 'even' for week 2 of the year", () => {
    // January 6, 2025 → week 2 → even
    vi.setSystemTime(new Date(2025, 0, 6, 12, 0, 0))
    expect(nowParity()).toBe("even")
  })

  it("matches the ISO week parity on weekdays across the year", () => {
    // ISO weeks 3, 16 and 20 of 2024 (the year starts on a Monday).
    vi.setSystemTime(new Date(2024, 0, 15, 12, 0, 0))
    expect(nowParity()).toBe("odd")
    vi.setSystemTime(new Date(2024, 3, 15, 12, 0, 0))
    expect(nowParity()).toBe("even")
    vi.setSystemTime(new Date(2024, 4, 15, 12, 0, 0))
    expect(nowParity()).toBe("even")
  })

  it("uses the supplied clock date instead of reading a second wall clock", () => {
    vi.setSystemTime(new Date("2025-01-01T12:00:00.000Z"))

    expect(nowParity(new Date("2025-01-06T12:00:00.000Z"))).toBe("even")
  })
})

describe("calendar weeks", () => {
  // Local calendar dates, as the mini-calendar hands them over.
  const monday = new Date(2026, 5, 15)
  const sunday = new Date(2026, 5, 21, 23, 59)

  it("starts a week on its Monday, from the Monday up to the Sunday", () => {
    expect(calendarWeekStart(monday)).toBe(Date.UTC(2026, 5, 15))
    expect(calendarWeekStart(sunday)).toBe(Date.UTC(2026, 5, 15))
    expect(calendarWeekStart(new Date(2026, 5, 22))).toBe(Date.UTC(2026, 5, 22))
    expect(calendarWeekStart(new Date(2027, 0, 3))).toBe(Date.UTC(2026, 11, 28))
  })

  it("moves whole weeks from today's week", () => {
    expect(offsetWeekStart(sunday, 0)).toBe(Date.UTC(2026, 5, 15))
    expect(offsetWeekStart(sunday, 2)).toBe(Date.UTC(2026, 5, 29))
    expect(offsetWeekStart(sunday, -1)).toBe(Date.UTC(2026, 5, 8))
  })

  it("counts the weeks between a date and today, across a year boundary", () => {
    expect(weekOffsetOfDate(sunday, monday)).toBe(0)
    expect(weekOffsetOfDate(new Date(2026, 5, 22), sunday)).toBe(1)
    expect(weekOffsetOfDate(new Date(2026, 5, 14), monday)).toBe(-1)
    expect(weekOffsetOfDate(new Date(2027, 0, 4), new Date(2026, 11, 27))).toBe(2)
  })
})

describe("isValidWeekOffset", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("accepts representable week offsets including the representable boundaries", () => {
    for (const offset of [0, 1, -1, 52, -52, 100, 14282767, -14288619]) {
      expect(isValidWeekOffset(offset)).toBe(true)
    }
  })

  it("rejects offsets that are not safe integers", () => {
    for (const offset of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e20]) {
      expect(isValidWeekOffset(offset)).toBe(false)
    }
  })

  it("rejects offsets outside the representable calendar range", () => {
    expect(isValidWeekOffset(99_999_999_999)).toBe(false)
    expect(isValidWeekOffset(-99_999_999_999)).toBe(false)
    expect(isValidWeekOffset(20_000_000)).toBe(false)
    // Monday is valid, Sunday overflows Date range.
    expect(isValidWeekOffset(14282768)).toBe(false)
    // Monday overflows Date range, Sunday is valid.
    expect(isValidWeekOffset(-14288660)).toBe(false)
    // Monday and Sunday are valid, ISO year start overflows Date range.
    expect(isValidWeekOffset(-14288659)).toBe(false)
  })

  it("validates offsets against the supplied today date instead of the system clock", () => {
    expect(isValidWeekOffset(14282767)).toBe(true)
    expect(isValidWeekOffset(14282767, new Date(2026, 5, 22, 12, 0, 0))).toBe(false)
    expect(isValidWeekOffset(14282768)).toBe(false)
    expect(isValidWeekOffset(14282768, new Date(2026, 5, 8, 12, 0, 0))).toBe(true)
  })
})
