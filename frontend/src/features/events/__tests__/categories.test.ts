import { describe, expect, it } from "vitest"

import {
  ALL_EVENT_CATEGORIES,
  getCategoryMeta,
  inferEventCategory,
  type EventCategory,
} from "@/features/events/categories"

describe("event categories metadata and inference", () => {
  it("returns exact labelKey and color metadata for every defined category", () => {
    const expectedEntries: Array<{ id: EventCategory; labelKey: string; color: string }> = [
      { id: "lecture", labelKey: "events:categories.lecture", color: "blue" },
      { id: "seminar", labelKey: "events:categories.seminar", color: "purple" },
      { id: "conference", labelKey: "events:categories.conference", color: "amber" },
      { id: "workshop", labelKey: "events:categories.workshop", color: "emerald" },
      { id: "social", labelKey: "events:categories.social", color: "sky" },
      { id: "sport", labelKey: "events:categories.sport", color: "rose" },
      { id: "other", labelKey: "events:categories.other", color: "slate" },
    ]

    expect(ALL_EVENT_CATEGORIES).toEqual(expectedEntries)
    for (const entry of expectedEntries) {
      expect(getCategoryMeta(entry.id)).toEqual({
        labelKey: entry.labelKey,
        color: entry.color,
      })
    }
  })

  it.each([
    ["Круглыйстол", "seminar"],
    ["Круглый стол", "seminar"],
    ["Roundtable", "seminar"],
    ["Round-table", "seminar"],
    ["Мастеркласс", "workshop"],
    ["Мастер-класс", "workshop"],
  ] as const)("matches optional-separator compound term %s as %s", (eventType, expected) => {
    expect(inferEventCategory(eventType)).toBe(expected)
  })

  it("does not expand German sharp-s into ss when inferring a category", () => {
    expect(inferEventCategory("claß")).toBe("other")
    expect(inferEventCategory("leßon")).toBe("other")
    expect(inferEventCategory("CLASS")).toBe("lecture")
    expect(inferEventCategory("LESSON")).toBe("lecture")
  })

  it.each([
    "встреча",
    "meetup",
    "вечер",
    "party",
    "концерт",
    "concert",
    "фестиваль",
    "festival",
    "выставка",
    "exhibition",
    "праздник",
    "celebration",
  ])("classifies social keyword %s as social", (keyword) => {
    expect(inferEventCategory(keyword)).toBe("social")
  })

  it("returns other for empty or undefined event types", () => {
    expect(inferEventCategory("")).toBe("other")
    expect(inferEventCategory(undefined)).toBe("other")
  })
})
