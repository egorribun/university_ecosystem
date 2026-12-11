import { describe, expect, it } from "vitest"
import { formatCampusDateTime } from "@/utils/campusTimezone"
import { getNotificationTime } from "../notificationTime"

// 15:00 on 7 December 2026 in Moscow (UTC+3, no daylight saving).
const NOW = new Date("2026-12-07T12:00:00.000Z")
const MSK = "Europe/Moscow"
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const relative = (createdAt: string, locale: string, now = NOW, timeZone: string | null = MSK) =>
  getNotificationTime(createdAt, now, locale, timeZone, `just now (${locale})`)?.relative

describe("getNotificationTime", () => {
  it("reads the first minute as just now, a server clock running ahead included", () => {
    expect(relative(ago(0), "ru-RU")).toBe("just now (ru-RU)")
    expect(relative(ago(MINUTE - 1), "en-US")).toBe("just now (en-US)")
    expect(relative(ago(-30_000), "ru-RU")).toBe("just now (ru-RU)")
  })

  it("counts minutes within the first hour", () => {
    expect(relative(ago(MINUTE), "ru-RU")).toBe("1 минуту назад")
    expect(relative(ago(5 * MINUTE), "ru-RU")).toBe("5 минут назад")
    expect(relative(ago(5 * MINUTE + 59_000), "en-US")).toBe("5 minutes ago")
    expect(relative(ago(HOUR - 1), "en-US")).toBe("59 minutes ago")
  })

  it("counts hours for the rest of the campus day", () => {
    expect(relative(ago(HOUR), "en-US")).toBe("1 hour ago")
    expect(relative(ago(3 * HOUR), "ru-RU")).toBe("3 часа назад")
    // 00:30 in Moscow, still today there.
    expect(relative("2026-12-06T21:30:00.000Z", "en-US")).toBe("14 hours ago")
  })

  it("names the previous campus day yesterday", () => {
    expect(relative("2026-12-06T18:00:00.000Z", "ru-RU")).toBe("вчера")
    expect(relative("2026-12-05T21:00:00.000Z", "en-US")).toBe("yesterday")
  })

  it("draws the day boundary in the campus zone, not in UTC", () => {
    // 23:30 Moscow on the 6th, read at 01:00 Moscow on the 7th: one UTC day.
    const lateEvening = "2026-12-06T20:30:00.000Z"
    const afterMidnight = new Date("2026-12-06T22:00:00.000Z")
    expect(relative(lateEvening, "en-US", afterMidnight)).toBe("yesterday")
    expect(relative(lateEvening, "en-US", afterMidnight, "UTC")).toBe("1 hour ago")
  })

  it("shows the date for older notifications, with the year once it is not this one", () => {
    expect(relative("2026-11-20T10:00:00.000Z", "ru-RU")).toBe("20 ноября")
    expect(relative("2026-11-20T10:00:00.000Z", "en-US")).toBe("November 20")
    // 1 January 2026 in Moscow, though still 31 December 2025 in UTC.
    expect(relative("2025-12-31T22:00:00.000Z", "en-US")).toBe("January 1")
    expect(relative("2025-12-20T10:00:00.000Z", "ru-RU")).toMatch(/^20 декабря 2025/u)
    expect(relative("2025-12-20T10:00:00.000Z", "en-US")).toBe("December 20, 2025")
  })

  it("carries the instant and its full campus date and time", () => {
    const createdAt = "2026-12-07T11:55:00Z"

    expect(getNotificationTime(createdAt, NOW, "ru-RU", MSK, "только что")).toEqual({
      iso: "2026-12-07T11:55:00.000Z",
      relative: "5 минут назад",
      absolute: formatCampusDateTime(createdAt, "ru-RU", MSK),
    })
    expect(formatCampusDateTime(createdAt, "ru-RU", MSK)).toContain("14:55")
  })

  it("has no label without a display zone or for an unreadable instant", () => {
    expect(getNotificationTime(ago(5 * MINUTE), NOW, "en-US", null, "just now")).toBeNull()
    expect(getNotificationTime("not a date", NOW, "en-US", MSK, "just now")).toBeNull()
  })
})
