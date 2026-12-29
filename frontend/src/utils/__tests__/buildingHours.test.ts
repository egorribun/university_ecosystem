import { describe, expect, it } from "vitest"
import { isOpenNow } from "../buildingHours"
import type { BuildingHours } from "@/data/campusBuildings"

describe("buildingHours utils", () => {
  const sampleHours: BuildingHours = {
    weekday: "08:00-22:00",
    saturday: "10:00-18:00",
    sunday: "closed",
  }

  describe("isOpenNow", () => {
    it("uses the supplied current time when checking opening hours", () => {
      expect(isOpenNow(sampleHours, new Date("2026-07-06T07:59:00Z"), "UTC")).toBe(false)
      expect(isOpenNow(sampleHours, new Date("2026-07-06T08:00:00Z"), "UTC")).toBe(true)
      expect(isOpenNow(sampleHours, new Date("2026-07-06T22:00:00Z"), "UTC")).toBe(false)
    })

    it("returns false if todayHours is falsy", () => {
      const emptyHours: BuildingHours = {
        weekday: "",
        saturday: "",
        sunday: "",
      }
      expect(isOpenNow(emptyHours, new Date("2026-07-06T12:00:00Z"), "UTC")).toBe(false)
    })

    it("returns true for 24/7", () => {
      const h: BuildingHours = {
        weekday: "24/7",
        saturday: "24/7",
        sunday: "24/7",
      }
      expect(isOpenNow(h, new Date("2026-07-06T03:00:00Z"), "UTC")).toBe(true)
      expect(isOpenNow(h, new Date("2026-07-05T03:00:00Z"), "UTC")).toBe(true)
    })

    it("returns false for closed or закрыто", () => {
      const h: BuildingHours = {
        weekday: "closed",
        saturday: "закрыто",
        sunday: "closed",
      }
      expect(isOpenNow(h, new Date("2026-07-06T12:00:00Z"), "UTC")).toBe(false)
      expect(isOpenNow(h, new Date("2026-07-04T12:00:00Z"), "UTC")).toBe(false)
    })

    it("returns false for malformed hour format", () => {
      const h: BuildingHours = {
        weekday: "not-a-time-format",
        saturday: "",
        sunday: "",
      }
      expect(isOpenNow(h, new Date("2026-07-06T12:00:00Z"), "UTC")).toBe(false)
    })

    it("handles regular hours (openMinutes < closeMinutes)", () => {
      // weekday: "08:00-22:00"
      // Before open
      expect(isOpenNow(sampleHours, new Date("2026-07-06T07:59:00Z"), "UTC")).toBe(false)

      // Exactly open
      expect(isOpenNow(sampleHours, new Date("2026-07-06T08:00:00Z"), "UTC")).toBe(true)

      // During
      expect(isOpenNow(sampleHours, new Date("2026-07-06T12:00:00Z"), "UTC")).toBe(true)

      // Exactly close (exclusive)
      expect(isOpenNow(sampleHours, new Date("2026-07-06T22:00:00Z"), "UTC")).toBe(false)
    })

    it("handles midnight wraparound hours (closeMinutes <= openMinutes)", () => {
      const wrapHours: BuildingHours = {
        weekday: "22:00-02:00",
        saturday: "",
        sunday: "",
      }

      // During wrap-around (before midnight)
      expect(isOpenNow(wrapHours, new Date("2026-07-06T23:00:00Z"), "UTC")).toBe(true)

      // During wrap-around (after midnight)
      expect(isOpenNow(wrapHours, new Date("2026-07-06T01:00:00Z"), "UTC")).toBe(true)

      // Outside wrap-around
      expect(isOpenNow(wrapHours, new Date("2026-07-06T12:00:00Z"), "UTC")).toBe(false)
    })

    it("reads the Sunday and Saturday schedules on weekend days", () => {
      const h: BuildingHours = { weekday: "closed", saturday: "10:00-18:00", sunday: "24/7" }

      // Sunday
      expect(isOpenNow(h, new Date("2026-07-05T12:00:00Z"), "UTC")).toBe(true)

      // Saturday
      expect(isOpenNow(h, new Date("2026-07-04T12:00:00Z"), "UTC")).toBe(true)
    })

    it("treats a day without published hours as closed", () => {
      const partial = {
        weekday: "08:00-22:00",
        saturday: "08:00-22:00",
      } as unknown as BuildingHours
      // Sunday
      expect(isOpenNow(partial, new Date("2026-07-05T12:00:00Z"), "UTC")).toBe(false)
    })

    it("accepts whitespace around the range separator", () => {
      const now = new Date("2026-07-06T12:00:00Z")
      expect(isOpenNow({ weekday: "08:00 - 22:00", saturday: "", sunday: "" }, now, "UTC")).toBe(
        true
      )
      expect(isOpenNow({ weekday: "08:00 – 22:00", saturday: "", sunday: "" }, now, "UTC")).toBe(
        true
      )
    })

    it("counts the minutes of the opening, closing and current time", () => {
      const h: BuildingHours = { weekday: "08:30-22:30", saturday: "", sunday: "" }

      expect(isOpenNow(h, new Date("2026-07-06T08:15:00Z"), "UTC")).toBe(false)
      expect(isOpenNow(h, new Date("2026-07-06T08:45:00Z"), "UTC")).toBe(true)
      expect(isOpenNow(h, new Date("2026-07-06T22:15:00Z"), "UTC")).toBe(true)
      expect(isOpenNow(h, new Date("2026-07-06T22:30:00Z"), "UTC")).toBe(false)
    })

    it("treats identical opening and closing times as open around the clock", () => {
      const h: BuildingHours = { weekday: "08:00-08:00", saturday: "", sunday: "" }

      expect(isOpenNow(h, new Date("2026-07-06T12:00:00Z"), "UTC")).toBe(true)
      expect(isOpenNow(h, new Date("2026-07-06T03:00:00Z"), "UTC")).toBe(true)
    })

    it("opens exactly at the opening time and closes exactly at the closing time across midnight", () => {
      const wrapHours: BuildingHours = { weekday: "22:00-02:00", saturday: "", sunday: "" }

      expect(isOpenNow(wrapHours, new Date("2026-07-06T22:00:00Z"), "UTC")).toBe(true)
      expect(isOpenNow(wrapHours, new Date("2026-07-06T02:00:00Z"), "UTC")).toBe(false)
      expect(isOpenNow(wrapHours, new Date("2026-07-06T01:59:00Z"), "UTC")).toBe(true)
    })
  })
  describe("explicit campus timezone", () => {
    it("uses campus time rather than the browser clock", () => {
      const now = new Date("2026-07-06T06:00:00Z")
      expect(isOpenNow(sampleHours, now, "UTC")).toBe(false)
      expect(isOpenNow(sampleHours, now, "Europe/Moscow")).toBe(true)
    })

    it("selects the campus weekday across a UTC date boundary", () => {
      const hours = { weekday: "00:00-23:00", saturday: "closed", sunday: "closed" }
      const now = new Date("2026-07-05T22:30:00Z")
      expect(isOpenNow(hours, now, "UTC")).toBe(false)
      expect(isOpenNow(hours, now, "Europe/Moscow")).toBe(true)
    })

    it.each([null, "", "not/a-timezone"])("does not guess an unavailable zone: %s", (zone) => {
      expect(isOpenNow(sampleHours, new Date("2026-07-06T12:00:00Z"), zone)).toBeNull()
    })

    it("does not report a status for an invalid instant", () => {
      expect(isOpenNow(sampleHours, new Date(Number.NaN), "UTC")).toBeNull()
    })
  })
})
