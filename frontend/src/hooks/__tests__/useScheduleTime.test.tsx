import { renderHook, act } from "@testing-library/react"
import type { ReactNode } from "react"
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { useScheduleTime } from "../useScheduleTime"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { Lesson } from "@/components/schedule/scheduleUtils"

const localCampusTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone
function renderScheduleTime<Result>(callback: () => Result) {
  return renderHook(callback, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <CampusTimezoneProvider timeZone={localCampusTimezone}>{children}</CampusTimezoneProvider>
    ),
  })
}

// Mock useTranslation
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: unknown) => {
      const opts = options as
        { count?: number; duration?: string; defaultValue?: string } | undefined
      if (key === "schedule:time.hours") return `${opts?.count}h`
      if (key === "schedule:time.minutes") return `${opts?.count}m`
      if (key === "schedule:time.hoursShort") return "h"
      if (key === "schedule:time.minutesShort") return "m"
      if (key === "schedule:timeLeft.current") return `left ${opts?.duration}`
      if (key === "schedule:timeLeft.next") return `in ${opts?.duration}`
      return opts?.defaultValue ?? key
    },
  }),
}))

const mockLessons: Lesson[] = [
  {
    id: "1",
    subject: "Math",
    start_time: "09:00",
    end_time: "10:30",
    room: "101",
    teacher: "Teacher 1",
    lesson_type: "lecture",
    weekday: "mon",
    parity: "both",
  },
  {
    id: "2",
    subject: "Physics",
    start_time: "11:00",
    end_time: "12:30",
    room: "102",
    teacher: "Teacher 2",
    lesson_type: "practice",
    weekday: "mon",
    parity: "both",
  },
]

describe("useScheduleTime", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("identifies current lesson and progress at 09:30", () => {
    const date = new Date(2026, 3, 26, 9, 30)
    vi.setSystemTime(date)

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))

    expect(result.current.currentLesson?.subject).toBe("Math")
    expect(result.current.nextLesson?.subject).toBe("Physics")
    expect(result.current.currentProgress).toBe(33) // (30 / 90) * 100 = 33.33 -> 33
    expect(result.current.timeLeftShort).toContain("1h")
  })

  it("finds a lesson that starts exactly when the current lesson ends", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 30))
    const adjacentLessons: Lesson[] = [
      mockLessons[0]!,
      { ...mockLessons[1]!, start_time: "10:30", end_time: "11:30" },
    ]

    const { result } = renderScheduleTime(() => useScheduleTime(adjacentLessons, true))

    expect(result.current.currentLesson?.subject).toBe("Math")
    expect(result.current.nextLesson?.subject).toBe("Physics")
  })

  it("identifies next lesson when between lessons at 10:45", () => {
    const date = new Date(2026, 3, 26, 10, 45)
    vi.setSystemTime(date)

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))

    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson?.subject).toBe("Physics")
    expect(result.current.currentProgress).toBe(0)
    expect(result.current.timeLeftText).toBe("in 15m")
  })

  it("returns no next lesson while the final lesson is in progress", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 11, 30))

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))

    expect(result.current.currentLesson?.subject).toBe("Physics")
    expect(result.current.nextLesson).toBeNull()
    expect(result.current.timeLeftShort).toBe("1h")
  })

  it("updates on ticker interval", () => {
    const date = new Date(2026, 3, 26, 9, 29, 59)
    vi.setSystemTime(date)

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))
    expect(result.current.nowTick.getMinutes()).toBe(29)

    act(() => {
      vi.advanceTimersByTime(31000) // Advance past the 30s interval
    })

    expect(result.current.nowTick.getMinutes()).toBe(30)
  })

  it("keeps the same tick when an interval fires within the same minute", () => {
    const date = new Date(2026, 3, 26, 9, 29, 5)
    vi.setSystemTime(date)

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))

    act(() => {
      vi.advanceTimersByTime(30_000)
    })

    expect(result.current.nowTick.getTime()).toBe(date.getTime())
  })

  it("refreshes the date after a hidden day even at the same wall-clock minute", () => {
    const before = new Date(2026, 6, 15, 9, 30)
    const after = new Date(2026, 6, 16, 9, 30)
    vi.setSystemTime(before)
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "hidden"
    let unmount: (() => void) | undefined
    try {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      })
      const rendered = renderScheduleTime(() => useScheduleTime(mockLessons, true))
      unmount = rendered.unmount
      expect(rendered.result.current.nowTick.getTime()).toBe(before.getTime())

      vi.setSystemTime(after)
      visibility = "visible"
      act(() => document.dispatchEvent(new Event("visibilitychange")))

      expect(rendered.result.current.nowTick.getTime()).toBe(after.getTime())
    } finally {
      unmount?.()
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility)
      } else {
        Reflect.deleteProperty(document, "visibilityState")
      }
    }
  })

  it("pauses ticker when page is hidden", () => {
    const date = new Date(2026, 3, 26, 9, 29, 59)
    vi.setSystemTime(date)

    // Mock document.visibilityState
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    })

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))

    act(() => {
      vi.advanceTimersByTime(60000)
    })

    // Should NOT update when hidden
    expect(result.current.nowTick.getMinutes()).toBe(29)

    // Switch to visible and trigger event
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
      Object.defineProperty(document, "visibilityState", {
        value: "visible",
        configurable: true,
      })
      document.dispatchEvent(new Event("visibilitychange"))
    })

    // Should update immediately on visibility change to visible
    expect(result.current.nowTick.getMinutes()).toBe(30) // 9:29:59 + 60s = 9:30:59
  })

  it("returns empty values when hasToday is false", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 30))

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, false))
    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson).toBeNull()
    expect(result.current.currentProgress).toBe(0)
  })

  it("formats a duration with both hours and minutes", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 0))
    const longLesson: Lesson = {
      ...mockLessons[0]!,
      id: "long",
      end_time: "10:45",
    }

    const { result } = renderScheduleTime(() => useScheduleTime([longLesson], true))

    expect(result.current.currentLesson?.id).toBe("long")
    expect(result.current.timeLeftShort).toBe("1h 45m")
    expect(result.current.currentProgress).toBe(0)
  })

  it("formats a current lesson with minutes only", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 5))
    const shortLesson: Lesson = {
      ...mockLessons[0]!,
      id: "short",
      end_time: "09:20",
    }

    const { result } = renderScheduleTime(() => useScheduleTime([shortLesson], true))

    expect(result.current.currentLesson?.id).toBe("short")
    expect(result.current.timeLeftShort).toBe("15m")
    expect(result.current.timeLeftText).toBe("left 15m")
  })

  it("uses safe defaults for malformed lesson times", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 30))
    const malformed: Lesson = {
      ...mockLessons[0]!,
      id: "malformed",
      start_time: null,
      end_time: "not-a-time",
    }

    const { result } = renderScheduleTime(() => useScheduleTime([malformed], true))

    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson).toBeNull()
    expect(result.current.timeLeftText).toBe("")
    expect(result.current.timeLeftShort).toBe("")
    expect(result.current.currentProgress).toBe(0)
  })

  it("rejects every malformed or inverted lesson boundary", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 30))
    const invalidLessons: Lesson[] = [
      { ...mockLessons[0]!, id: "missing-start", start_time: null, end_time: "10:00" },
      { ...mockLessons[0]!, id: "missing-end", start_time: "09:00", end_time: null },
      { ...mockLessons[0]!, id: "inverted", start_time: "10:00", end_time: "09:00" },
    ]

    const { result } = renderScheduleTime(() => useScheduleTime(invalidLessons, true))

    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson).toBeNull()
    expect(result.current.timeLeftText).toBe("")
    expect(result.current.currentProgress).toBe(0)
  })

  it("returns empty countdowns when today has lessons but none are current or next", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 13, 0))

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))

    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson).toBeNull()
    expect(result.current.timeLeftText).toBe("")
    expect(result.current.timeLeftShort).toBe("")
    expect(result.current.currentProgress).toBe(0)
  })

  it("ignores zero-length lessons where start and end times are equal", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 0))
    const zeroLength: Lesson = {
      ...mockLessons[0]!,
      id: "zero-length",
      start_time: "09:30",
      end_time: "09:30",
    }

    const { result } = renderScheduleTime(() => useScheduleTime([zeroLength], true))

    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson).toBeNull()
  })

  it("does not offer a one-minute lesson that has just ended as the next lesson", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 1))
    const brief: Lesson = {
      ...mockLessons[0]!,
      id: "brief",
      start_time: "09:00",
      end_time: "09:01",
    }

    const { result } = renderScheduleTime(() => useScheduleTime([brief], true))

    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson).toBeNull()
    expect(result.current.timeLeftText).toBe("")
  })

  it("offers a lesson that starts in the coming minute as the next lesson", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 8, 59))

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))

    expect(result.current.nextLesson?.subject).toBe("Math")
    expect(result.current.timeLeftShort).toBe("1m")
  })

  it("treats the exact end minute of a lesson as already ended", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 10, 30))

    const { result } = renderScheduleTime(() => useScheduleTime(mockLessons, true))

    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson?.subject).toBe("Physics")
    expect(result.current.timeLeftShort).toBe("30m")
    expect(result.current.timeLeftText).toBe("in 30m")
  })

  it("skips overlapping lessons starting before the current lesson ends when selecting nextLesson", () => {
    vi.setSystemTime(new Date(2026, 3, 26, 9, 30))
    const overlapping: Lesson[] = [
      { ...mockLessons[0]!, id: "current", start_time: "09:00", end_time: "10:30" },
      { ...mockLessons[1]!, id: "overlap", start_time: "10:00", end_time: "11:00" },
      { ...mockLessons[1]!, id: "after", start_time: "11:00", end_time: "12:00" },
    ]

    const { result } = renderScheduleTime(() => useScheduleTime(overlapping, true))

    expect(result.current.currentLesson?.id).toBe("current")
    expect(result.current.nextLesson?.id).toBe("after")
  })

  it("formats full countdown text for hours-only, hours-and-minutes, and between-lesson short badges", () => {
    const longLesson: Lesson = {
      ...mockLessons[0]!,
      id: "long",
      start_time: "09:00",
      end_time: "10:45",
    }

    const atStart = renderScheduleTime(() =>
      useScheduleTime([longLesson, mockLessons[1]!], true, new Date(2026, 3, 26, 9, 0))
    )
    expect(atStart.result.current.timeLeftText).toBe("left 1h 45m")
    expect(atStart.result.current.timeLeftShort).toBe("1h 45m")

    const atExactHour = renderScheduleTime(() =>
      useScheduleTime([longLesson, mockLessons[1]!], true, new Date(2026, 3, 26, 9, 45))
    )
    expect(atExactHour.result.current.timeLeftText).toBe("left 1h")
    expect(atExactHour.result.current.timeLeftShort).toBe("1h")

    const between = renderScheduleTime(() =>
      useScheduleTime([longLesson, mockLessons[1]!], true, new Date(2026, 3, 26, 10, 45))
    )
    expect(between.result.current.currentLesson).toBeNull()
    expect(between.result.current.nextLesson?.subject).toBe("Physics")
    expect(between.result.current.timeLeftText).toBe("in 15m")
    expect(between.result.current.timeLeftShort).toBe("15m")
  })

  it("updates countdown texts and progress when externalNow advances", () => {
    const { result, rerender, unmount } = renderHook(
      ({ now }: { now: Date }) => useScheduleTime(mockLessons, true, now),
      {
        initialProps: { now: new Date(2026, 3, 26, 9, 30) },
        wrapper: ({ children }: { children: ReactNode }) => (
          <CampusTimezoneProvider timeZone={localCampusTimezone}>{children}</CampusTimezoneProvider>
        ),
      }
    )

    expect(result.current.timeLeftText).toBe("left 1h")
    expect(result.current.timeLeftShort).toBe("1h")
    expect(result.current.currentProgress).toBe(33)

    rerender({ now: new Date(2026, 3, 26, 9, 45) })

    expect(result.current.timeLeftText).toBe("left 45m")
    expect(result.current.timeLeftShort).toBe("45m")
    expect(result.current.currentProgress).toBe(50)
    unmount()
  })

  it("keeps the internal clock idle while externalNow is supplied so switching to live time in a hidden tab preserves the initial minute", () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibilityState: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    })

    const initialInstant = new Date("2026-04-26T09:00:00Z")
    const shortLesson: Lesson = {
      ...mockLessons[0]!,
      id: "one-minute-lesson",
      start_time: "09:00",
      end_time: "09:01",
    }

    try {
      vi.setSystemTime(initialInstant)
      const { result, rerender, unmount } = renderHook(
        ({ now }: { now?: Date }) => useScheduleTime([shortLesson], true, now),
        {
          initialProps: { now: initialInstant as Date | undefined },
          wrapper: ({ children }: { children: ReactNode }) => (
            <CampusTimezoneProvider timeZone="UTC">{children}</CampusTimezoneProvider>
          ),
        }
      )

      act(() => {
        vi.advanceTimersByTime(60_000)
      })

      visibilityState = "hidden"
      rerender({ now: undefined })

      expect(result.current.currentLesson?.id).toBe("one-minute-lesson")
      expect(result.current.timeLeftShort).toBe("1m")
      unmount()
    } finally {
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility)
      } else {
        Reflect.deleteProperty(document, "visibilityState")
      }
    }
  })
})
