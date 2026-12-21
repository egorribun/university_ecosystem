import { describe, expect, it } from "vitest"
import {
  ALL_CATEGORIES,
  getCategoryMeta,
  inferCategory,
  inferNewsCategory,
  type NewsCategory,
} from "@/features/news/categories"

describe("news categories metadata and keyword edge cases", () => {
  it.each<[NewsCategory, { labelKey: string; color: string }]>([
    ["education", { labelKey: "news:categories.education", color: "blue" }],
    ["sport", { labelKey: "news:categories.sport", color: "emerald" }],
    ["science", { labelKey: "news:categories.science", color: "purple" }],
    ["events", { labelKey: "news:categories.events", color: "amber" }],
    ["campus", { labelKey: "news:categories.campus", color: "sky" }],
    ["general", { labelKey: "news:categories.general", color: "slate" }],
  ])("returns the configured label key and color token for %s", (category, expected) => {
    expect(getCategoryMeta(category)).toEqual(expected)
  })

  it("exposes all six categories in filter display order with complete metadata", () => {
    expect(ALL_CATEGORIES).toEqual([
      { id: "education", labelKey: "news:categories.education", color: "blue" },
      { id: "sport", labelKey: "news:categories.sport", color: "emerald" },
      { id: "science", labelKey: "news:categories.science", color: "purple" },
      { id: "events", labelKey: "news:categories.events", color: "amber" },
      { id: "campus", labelKey: "news:categories.campus", color: "sky" },
      { id: "general", labelKey: "news:categories.general", color: "slate" },
    ])
  })

  it("matches compound keywords written without a separator character", () => {
    expect(inferCategory("University Openday", "Registration is now open")).toBe("events")
    expect(inferCategory("Free WiFi upgrade", "Faster network access in halls")).toBe("campus")
  })

  it("normalizes text via lowercase rather than uppercase case-expanding ligatures", () => {
    // The Unicode 'fi' ligature (\uFB01) stays unchanged under toLowerCase(), whereas
    // toUpperCase() expands it to 'FI' and would spuriously match the wi.?fi rule.
    expect(inferCategory("Free Wi\uFB01 upgrade", "New hardware announcement")).toBe("general")
  })

  it("falls back to the primary title when English title contains only whitespace", () => {
    expect(
      inferNewsCategory({
        title: "Расписание экзаменов",
        content: "Новое объявление",
        title_en: "   ",
        content_en: "General notice",
      })
    ).toBe("education")
  })
})
