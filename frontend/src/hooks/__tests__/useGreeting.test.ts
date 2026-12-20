import { createElement, Suspense, type ReactNode } from "react"
import { createLazyI18n } from "@/tests/__tests__/lazyI18nTestHelper"
import { renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { getContextualEmoji, getGreetingKey, getSpecialGreeting, useGreeting } from "../useGreeting"

// These pure-helper functions are exported and tested directly —
// no React rendering required (no i18n dependency in the extracted helpers).

describe("getGreetingKey", () => {
  it.each([
    [4, "morning"],
    [7, "morning"],
    [11, "morning"],
    [12, "afternoon"],
    [16, "afternoon"],
    [17, "evening"],
    [23, "evening"],
    [0, "night"],
    [3, "night"],
  ] as const)("returns %s for hour %i", (hour, expected) => {
    expect(getGreetingKey(hour)).toBe(expected)
  })
})

describe("getSpecialGreeting", () => {
  it("returns 'newYear' for January 1st", () => {
    expect(getSpecialGreeting(new Date(2025, 0, 1))).toBe("newYear")
  })

  it("returns 'newYearEve' for December 31st", () => {
    expect(getSpecialGreeting(new Date(2024, 11, 31))).toBe("newYearEve")
  })

  it("returns 'knowledgeDay' for September 1st", () => {
    expect(getSpecialGreeting(new Date(2025, 8, 1))).toBe("knowledgeDay")
  })

  it("returns null for a regular day", () => {
    expect(getSpecialGreeting(new Date(2025, 5, 15))).toBeNull()
  })

  it("returns null for January 2nd (just after New Year)", () => {
    expect(getSpecialGreeting(new Date(2025, 0, 2))).toBeNull()
  })
})

describe("getContextualEmoji", () => {
  // ---------------------------------------------------------------------------
  // Special day overrides time-of-day emoji
  // ---------------------------------------------------------------------------
  it("returns 🎄 on New Year regardless of time and weekday", () => {
    expect(getContextualEmoji("morning", 3, "newYear")).toBe("🎄")
    expect(getContextualEmoji("night", 5, "newYearEve")).toBe("🎄")
  })

  it("returns 🎓 on Knowledge Day", () => {
    expect(getContextualEmoji("morning", 1, "knowledgeDay")).toBe("🎓")
  })

  // ---------------------------------------------------------------------------
  // Time-of-day defaults
  // ---------------------------------------------------------------------------
  it("returns ☀️ for a default morning", () => {
    expect(getContextualEmoji("morning", 2, null)).toBe("☀️")
  })

  it("returns 🌤️ for a default afternoon", () => {
    expect(getContextualEmoji("afternoon", 2, null)).toBe("🌤️")
  })

  it("returns 🌆 for a default evening", () => {
    expect(getContextualEmoji("evening", 2, null)).toBe("🌆")
  })

  it("returns 🌙 for night", () => {
    expect(getContextualEmoji("night", 2, null)).toBe("🌙")
  })

  // ---------------------------------------------------------------------------
  // Friday party override (day 5)
  // ---------------------------------------------------------------------------
  it("returns 🎉 on Friday morning", () => {
    expect(getContextualEmoji("morning", 5, null)).toBe("🎉")
  })

  it("returns 🎉 on Friday afternoon", () => {
    expect(getContextualEmoji("afternoon", 5, null)).toBe("🎉")
  })

  it("returns 🎉 on Friday evening", () => {
    expect(getContextualEmoji("evening", 5, null)).toBe("🎉")
  })

  // ---------------------------------------------------------------------------
  // Monday sleepy emoji
  // ---------------------------------------------------------------------------
  it("returns 😴 on Monday morning", () => {
    expect(getContextualEmoji("morning", 1, null)).toBe("😴")
  })

  it("returns default afternoon emoji on Monday afternoon (no Monday override)", () => {
    expect(getContextualEmoji("afternoon", 1, null)).toBe("🌤️")
  })
})

describe("useGreeting", () => {
  it("uses the special-date translation and keeps a normal date on the time-of-day path", () => {
    const special = renderHook(() => useGreeting(new Date(2025, 0, 1, 9, 0)))
    expect(special.result.current.specialKey).toBe("newYear")
    expect(special.result.current.greeting).toBe("dashboard:greeting.special.newYear")

    const regular = renderHook(() => useGreeting(new Date(2025, 5, 15, 20, 0)))
    expect(regular.result.current.specialKey).toBeNull()
    expect(regular.result.current.greeting).toBe("dashboard:greeting.evening")
  })
})

describe("useGreeting campus clock", () => {
  it.each([
    // 31 December 21:30 UTC is already New Year's Day 00:30 in Moscow.
    ["UTC", "2026-12-31T21:30:00.000Z", "evening", "newYearEve", "🎄"],
    ["Europe/Moscow", "2026-12-31T21:30:00.000Z", "night", "newYear", "🎄"],
    // Sunday 18:00 UTC is Monday 08:00 on Kiritimati (UTC+14): a sleepy Monday morning.
    ["UTC", "2026-10-18T18:00:00.000Z", "evening", null, "🌆"],
    ["Pacific/Kiritimati", "2026-10-18T18:00:00.000Z", "morning", null, "😴"],
  ] as const)(
    "greets by the %s campus hour, date and weekday at %s",
    (timeZone, instant, greetingKey, specialKey, emoji) => {
      const { result } = renderHook(() => useGreeting(new Date(instant), timeZone))

      expect(result.current.greetingKey).toBe(greetingKey)
      expect(result.current.specialKey).toBe(specialKey)
      expect(result.current.emoji).toBe(emoji)
    }
  )
})

describe("useGreeting boundaries and translation integration", () => {
  it("treats hours above 23 as night", () => {
    // Out-of-range evening hours resolve to night greeting.
    expect(getGreetingKey(24)).toBe("night")
    expect(getGreetingKey(25)).toBe("night")
  })

  it("returns null for the 31st of non-December months and non-1st days in September", () => {
    expect(getSpecialGreeting(new Date(2025, 0, 31))).toBeNull()
    expect(getSpecialGreeting(new Date(2025, 8, 2))).toBeNull()
  })

  it("updates the contextual emoji when time-of-day, weekday, or special date changes", () => {
    const { result, rerender } = renderHook(
      ({ time }: { time: Date }) => useGreeting(time, "UTC"),
      { initialProps: { time: new Date("2025-06-17T09:00:00.000Z") } }
    )
    expect(result.current.emoji).toBe("☀️")

    rerender({ time: new Date("2025-06-17T20:00:00.000Z") })
    expect(result.current.emoji).toBe("🌆")

    rerender({ time: new Date("2025-06-16T09:00:00.000Z") })
    expect(result.current.emoji).toBe("😴")

    rerender({ time: new Date("2025-01-01T09:00:00.000Z") })
    expect(result.current.emoji).toBe("🎄")
  })

  it("loads the dashboard namespace and falls back to time-of-day when a special translation is absent", async () => {
    vi.resetModules()
    vi.doUnmock("react-i18next")
    try {
      const { I18nextProvider } = await import("react-i18next")
      const { useGreeting: useRealGreeting } = await import("../useGreeting")

      const instance = await createLazyI18n({
        dashboard: {
          greeting: {
            morning: "Good morning",
            afternoon: "Good afternoon",
            evening: "Good evening",
            night: "Good night",
          },
        },
      })

      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(
          Suspense,
          { fallback: null },
          createElement(I18nextProvider, { i18n: instance }, children)
        )

      const regular = renderHook(
        () => useRealGreeting(new Date("2025-06-17T09:00:00.000Z"), "UTC"),
        { wrapper }
      )
      expect(regular.result.current.greeting).toBe("Good morning")

      const specialFallback = renderHook(
        () => useRealGreeting(new Date("2025-01-01T09:00:00.000Z"), "UTC"),
        { wrapper }
      )
      expect(specialFallback.result.current.specialKey).toBe("newYear")
      expect(specialFallback.result.current.greeting).toBe("Good morning")
    } finally {
      vi.doMock("react-i18next", () => ({
        useTranslation: () => ({ t: (key: string) => key }),
      }))
      vi.resetModules()
    }
  })
})
