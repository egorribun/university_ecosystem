import { afterEach, describe, expect, it, vi } from "vitest"
import {
  calendarDateParity,
  isoWeekNumber,
  nowParity,
  offsetWeekStart,
  weekStartParity,
} from "../scheduleUtils"

/**
 * The dashboard's week parity must match the backend, which uses the ISO
 * week number (``date.isocalendar()``): odd ISO weeks are "odd".
 */
describe("ISO week parity", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    [new Date(2021, 0, 1), 53], // Friday: still ISO week 53 of 2020
    [new Date(2021, 0, 3), 53], // Sunday closes that week
    [new Date(2021, 0, 4), 1], // Monday opens ISO week 1
    [new Date(2024, 11, 30), 1], // Monday: ISO week 1 of 2025
    [new Date(2025, 0, 4), 1], // Saturday
    [new Date(2025, 0, 5), 1], // Sunday
    [new Date(2025, 0, 6), 2],
    [new Date(2026, 8, 24), 39],
    [new Date(2026, 11, 28), 53], // 2026 has 53 ISO weeks
    [new Date(2027, 0, 3), 53], // Sunday
    [new Date(2027, 0, 4), 1],
  ])("numbers %s as ISO week %i", (date, week) => {
    expect(isoWeekNumber(date)).toBe(week)
  })

  it.each([
    [new Date(2025, 0, 4, 12), "odd"],
    [new Date(2025, 0, 5, 12), "odd"],
    [new Date(2025, 0, 6, 12), "even"],
    [new Date(2027, 0, 4, 12), "odd"],
    [new Date(2026, 8, 24, 12), "odd"],
  ])("reports %s as an %s week", (now, parity) => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    expect(nowParity()).toBe(parity)
  })
})

describe("campus ISO week parity", () => {
  it("uses the campus date across a UTC/Moscow week boundary", () => {
    const instant = new Date("2026-10-18T21:30:00.000Z")

    expect(isoWeekNumber(instant, "UTC")).toBe(42)
    expect(nowParity(instant, "UTC")).toBe("even")
    expect(isoWeekNumber(instant, "Europe/Moscow")).toBe(43)
    expect(nowParity(instant, "Europe/Moscow")).toBe("odd")
  })

  it("recognizes the campus ISO week transition from 53 to 1", () => {
    const instant = new Date("2021-01-03T21:30:00.000Z")

    expect(isoWeekNumber(instant, "UTC")).toBe(53)
    expect(isoWeekNumber(instant, "Europe/Moscow")).toBe(1)
  })

  it("retains local-calendar semantics for an invalid timezone", () => {
    const localDate = new Date(2026, 9, 19, 12)

    expect(isoWeekNumber(localDate, "Invalid/Timezone")).toBe(isoWeekNumber(localDate))
    expect(nowParity(localDate, "Invalid/Timezone")).toBe(nowParity(localDate))
  })

  it.each([
    [2026, 9, 19, "odd"], // ISO week 43
    [2026, 9, 26, "even"], // ISO week 44
    [2026, 11, 28, "odd"], // ISO week 53 of 2026
    [2027, 0, 4, "odd"], // ISO week 1 of 2027
    [2027, 0, 11, "even"], // ISO week 2
    [2025, 0, 6, "even"], // ISO week 2 of 2025
  ])(
    "gives the parity of the calendar date %i-%i-%i without reading any clock: %s",
    (year, month, day, parity) => {
      expect(calendarDateParity(year, month, day)).toBe(parity)
    }
  )

  it.each([
    [new Date(2026, 5, 15), -1, "even"], // ISO week 24
    [new Date(2026, 5, 15), 0, "odd"], // ISO week 25
    [new Date(2026, 5, 15), 1, "even"], // ISO week 26
    [new Date(2026, 5, 15), 2, "odd"], // ISO week 27
    [new Date(2025, 11, 22), 0, "even"], // ISO week 52 of 2025
    [new Date(2025, 11, 22), 1, "odd"], // ISO week 1 of 2026
    [new Date(2025, 11, 22), 2, "even"], // ISO week 2 of 2026
    [new Date(2026, 11, 28), -1, "even"], // ISO week 52 of 2026
    [new Date(2026, 11, 28), 0, "odd"], // ISO week 53 of 2026
    [new Date(2026, 11, 28), 1, "odd"], // ISO week 1 of 2027
    [new Date(2026, 11, 28), 2, "even"], // ISO week 2 of 2027
  ])("gives the parity of %s shifted by %i week(s): %s", (today, offset, parity) => {
    expect(weekStartParity(offsetWeekStart(today, offset))).toBe(parity)
  })
})
