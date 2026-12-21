import { describe, expect, it } from "vitest"

import type { BuildingHours } from "@/data/campusBuildings"
import { isOpenNow } from "../buildingHours"

describe("buildingHours explicit timezone minute boundaries", () => {
  const hours: BuildingHours = {
    weekday: "08:30-18:30",
    saturday: "closed",
    sunday: "closed",
  }

  it("adds clock minutes rather than subtracting them when evaluating explicit campus timezones", () => {
    // 2026-07-06 is Monday: 08:45 UTC is open (525 >= 510); subtracting minutes yields 07:15 (435 < 510).
    expect(isOpenNow(hours, new Date("2026-07-06T08:45:00Z"), "UTC")).toBe(true)
    // 18:45 UTC is closed (1125 >= 1110); subtracting minutes yields 17:15 (1035 < 1110).
    expect(isOpenNow(hours, new Date("2026-07-06T18:45:00Z"), "UTC")).toBe(false)

    // Same minute-boundary checks in a non-UTC zone (Europe/Moscow = UTC+3).
    expect(isOpenNow(hours, new Date("2026-07-06T05:45:00Z"), "Europe/Moscow")).toBe(true)
    expect(isOpenNow(hours, new Date("2026-07-06T15:45:00Z"), "Europe/Moscow")).toBe(false)
  })
})
