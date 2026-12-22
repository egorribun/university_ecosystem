import { describe, expect, it } from "vitest"

import { compareNewestFirst } from "../timelineOrder"

const newer = { date: "2026-06-10T09:00:00Z" }
const older = { date: "2026-06-01T09:00:00Z" }
const unreadable = { date: "not a date" }

describe("compareNewestFirst", () => {
  it("puts the newer entry first", () => {
    expect(compareNewestFirst(newer, older)).toBeLessThan(0)
    expect(compareNewestFirst(older, newer)).toBeGreaterThan(0)
  })

  it("keeps entries from the same moment together", () => {
    expect(compareNewestFirst(newer, { date: newer.date })).toBe(0)
  })

  it("puts an entry with an unreadable date after any readable one, whichever side it is on", () => {
    expect(compareNewestFirst(unreadable, older)).toBeGreaterThan(0)
    expect(compareNewestFirst(older, unreadable)).toBeLessThan(0)
  })

  it("does not rank two entries that both have unreadable dates", () => {
    expect(compareNewestFirst(unreadable, { date: "" })).toBe(0)
  })

  it("is consistent in both directions for every pair, so any sort algorithm orders the same way", () => {
    const entries = [unreadable, older, newer, { date: "also not a date" }, { date: newer.date }]
    for (const a of entries) {
      for (const b of entries) {
        expect(Math.sign(compareNewestFirst(a, b))).toBe(-Math.sign(compareNewestFirst(b, a)) || 0)
      }
    }
    expect([...entries].sort(compareNewestFirst).map((entry) => entry.date)).toEqual([
      newer.date,
      newer.date,
      older.date,
      "not a date",
      "also not a date",
    ])
  })
})
