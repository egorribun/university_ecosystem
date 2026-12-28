import { describe, expect, it } from "vitest"
import { toDate, formatDate, formatRelativeTime, add, presets } from "@/utils/date"

describe("date utilities", () => {
  describe("toDate", () => {
    it("returns the same Date object when given a Date", () => {
      const date = new Date("2024-06-15T12:00:00Z")
      expect(toDate(date)).toBe(date)
    })

    it("creates Date from ISO string", () => {
      const result = toDate("2024-06-15T12:00:00Z")
      expect(result).toBeInstanceOf(Date)
      expect(result.toISOString()).toBe("2024-06-15T12:00:00.000Z")
    })

    it("creates Date from timestamp number", () => {
      const timestamp = 1718452800000 // 2024-06-15T12:00:00Z
      const result = toDate(timestamp)
      expect(result).toBeInstanceOf(Date)
      expect(result.getTime()).toBe(timestamp)
    })

    it("returns invalid Date for invalid string", () => {
      const result = toDate("not-a-date")
      expect(isNaN(result.getTime())).toBe(true)
    })
  })

  describe("formatDate", () => {
    it("formats date with default options", () => {
      const result = formatDate("2024-06-15T12:00:00Z")
      expect(typeof result).toBe("string")
      expect(result.length).toBeGreaterThan(0)
    })

    it("formats date with custom options", () => {
      const result = formatDate(
        "2024-06-15T12:00:00Z",
        { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" },
        "en-US"
      )
      expect(result).toContain("June")
      expect(result).toContain("15")
      expect(result).toContain("2024")
    })

    it("returns empty string for invalid date", () => {
      expect(formatDate("invalid")).toBe("")
    })

    it("handles empty string input", () => {
      expect(formatDate("")).toBe("")
    })

    it("respects locale parameter", () => {
      const enResult = formatDate("2024-06-15", { month: "long" }, "en-US")
      const ruResult = formatDate("2024-06-15", { month: "long" }, "ru-RU")
      // Results should differ because of different locales
      expect(enResult).not.toBe(ruResult)
    })
  })

  describe("presets", () => {
    it("chatGroup preset has month, day, year", () => {
      expect(presets.chatGroup).toEqual({
        month: "long",
        day: "numeric",
        year: "numeric",
      })
    })

    it("chatTime preset has hour and minute", () => {
      expect(presets.chatTime).toEqual({
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    })

    // Audit rows are formatted in the campus display zone by their caller, so
    // the presets themselves must not pin a zone (formerly Europe/Moscow).
    it("auditDate preset has month and day and no fixed timezone", () => {
      expect(presets.auditDate).toEqual({ month: "short", day: "numeric" })
      expect(presets.auditDate).not.toHaveProperty("timeZone")
    })

    it("auditTime preset includes seconds and no fixed timezone", () => {
      expect(presets.auditTime).toEqual({
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      })
      expect(presets.auditTime).not.toHaveProperty("timeZone")
    })

    it("full preset includes year, month, day, hour, minute", () => {
      expect(presets.full).toMatchObject({
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    })
  })

  describe("formatRelativeTime", () => {
    it("formats time a few seconds ago", () => {
      const recent = new Date(Date.now() - 10_000)
      const result = formatRelativeTime(recent, "en-US")
      expect(typeof result).toBe("string")
      expect(result.length).toBeGreaterThan(0)
    })

    it("formats time minutes ago", () => {
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000)
      const result = formatRelativeTime(fiveMinAgo, "en-US")
      expect(result).toContain("5")
      expect(result).toContain("minute")
    })

    it("formats future time", () => {
      const future = new Date(Date.now() + 3660_000) // 1 hour and 1 minute from now
      const result = formatRelativeTime(future, "en-US")
      expect(result).toMatch(/hour|in 61 minutes/)
    })

    it("formats days ago", () => {
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600_000)
      const result = formatRelativeTime(twoDaysAgo, "en-US")
      expect(result).toContain("2")
      expect(result).toContain("day")
    })
  })

  describe("add", () => {
    it("adds days", () => {
      const base = new Date(2024, 5, 15)
      const result = add(base, 3, "day")
      expect(result.getDate()).toBe(18)
    })

    it("subtracts days", () => {
      const base = new Date(2024, 5, 15)
      const result = add(base, -5, "day")
      expect(result.getDate()).toBe(10)
    })

    it("adds hours", () => {
      const base = new Date(2024, 5, 15, 10)
      const result = add(base, 3, "hour")
      expect(result.getHours()).toBe(13)
    })

    it("adds minutes", () => {
      const base = new Date(2024, 5, 15, 10, 0)
      const result = add(base, 30, "minute")
      expect(result.getMinutes()).toBe(30)
    })

    it("adds months", () => {
      const base = new Date(2024, 0, 15) // Jan 15
      const result = add(base, 2, "month")
      expect(result.getMonth()).toBe(2) // March
    })

    it("adds years", () => {
      const base = new Date(2024, 5, 15)
      const result = add(base, 1, "year")
      expect(result.getFullYear()).toBe(2025)
    })

    it("does not mutate the original date", () => {
      const base = new Date(2024, 5, 15)
      const originalTime = base.getTime()
      add(base, 5, "day")
      expect(base.getTime()).toBe(originalTime)
    })

    it("handles month overflow (e.g. Jan 31 + 1 month)", () => {
      const base = new Date(2024, 0, 31) // Jan 31
      const result = add(base, 1, "month")
      // JS Date rolls over: Feb 31 → March 2 (2024 is leap year)
      expect(result.getMonth()).toBeGreaterThanOrEqual(1)
    })
  })
})
