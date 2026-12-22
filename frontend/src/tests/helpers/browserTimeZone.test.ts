import { afterEach, describe, expect, it, vi } from "vitest"

import { mockBrowserTimeZone } from "./browserTimeZone"

// 22:30 on New Year's Eve in UTC: already 2027 east of UTC+1:30.
const INSTANT = "2026-12-31T22:30:15.250Z"

let browser: ReturnType<typeof mockBrowserTimeZone> | undefined

afterEach(() => {
  browser?.restore()
  browser = undefined
  vi.useRealTimers()
})

describe("mockBrowserTimeZone", () => {
  it.each([
    { zone: "UTC", wall: [2026, 11, 31, 4, 22, 30, 15], offset: 0, date: "12/31/2026" },
    { zone: "Europe/Moscow", wall: [2027, 0, 1, 5, 1, 30, 15], offset: -180, date: "1/1/2027" },
    {
      zone: "Pacific/Honolulu",
      wall: [2026, 11, 31, 4, 12, 30, 15],
      offset: 600,
      date: "12/31/2026",
    },
    {
      zone: "Pacific/Kiritimati",
      wall: [2027, 0, 1, 5, 12, 30, 15],
      offset: -840,
      date: "1/1/2027",
    },
  ])("reads the wall clock of $zone whatever the host zone", ({ zone, wall, offset, date }) => {
    browser = mockBrowserTimeZone(zone)
    const instant = new Date(INSTANT)

    expect([
      instant.getFullYear(),
      instant.getMonth(),
      instant.getDate(),
      instant.getDay(),
      instant.getHours(),
      instant.getMinutes(),
      instant.getSeconds(),
    ]).toEqual(wall)
    expect(instant.getTimezoneOffset()).toBe(offset)
    expect(instant.toLocaleDateString("en-US")).toBe(date)
    expect(instant.toLocaleString("en-US")).toContain(date)
    expect(instant.toLocaleTimeString("en-GB")).toBe(`${String(wall[4]).padStart(2, "0")}:30:15`)
    expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone)
    expect(new Intl.DateTimeFormat("en-US").format(instant)).toBe(date)
  })

  it("covers dates made before and after fake timers replaced Date", () => {
    const before = new Date(INSTANT)
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(before)
    browser = mockBrowserTimeZone("Pacific/Kiritimati")

    expect(new Date().getFullYear()).toBe(2027)
    expect(before.getFullYear()).toBe(2027)
  })

  it.each(["setFullYear", "setMonth", "setDate", "setHours", "setMinutes"] as const)(
    "throws on Date#%s instead of writing in the host zone",
    (setter) => {
      browser = mockBrowserTimeZone("Pacific/Kiritimati")
      const instant = new Date(INSTANT)

      expect(() => instant[setter](15)).toThrow(`does not model Date#${setter}`)
      expect(instant.toISOString()).toBe(INSTANT)

      browser.restore()
      instant[setter](15)
      expect(instant.toISOString()).not.toBe(INSTANT)
    }
  )

  it("refuses to stack a second zone and leaves the first one working", () => {
    browser = mockBrowserTimeZone("Europe/Moscow")

    expect(() => mockBrowserTimeZone("Pacific/Honolulu")).toThrow("call restore() first")
    expect(new Date(INSTANT).getHours()).toBe(1)
    expect(new Date(INSTANT).toLocaleDateString("en-US")).toBe("1/1/2027")

    browser.restore()
    browser = mockBrowserTimeZone("Pacific/Honolulu")
    expect(new Date(INSTANT).getHours()).toBe(12)
  })

  it("keeps an explicit zone, moves to another browser zone and restores the host", () => {
    const hostHour = new Date(INSTANT).getHours()
    const hostZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    browser = mockBrowserTimeZone("Europe/Moscow")

    expect(new Date(INSTANT).toLocaleDateString("en-US", { timeZone: "UTC" })).toBe("12/31/2026")
    browser.moveTo("Pacific/Honolulu")
    expect(new Date(INSTANT).getHours()).toBe(12)
    expect(new Date(Number.NaN).getFullYear()).toBeNaN()

    browser.restore()
    expect(new Date(INSTANT).getHours()).toBe(hostHour)
    expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(hostZone)
  })
})
