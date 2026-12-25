// Behavioral tests for useMinuteClock minute-boundary scheduling, snapshot freshness, and enable toggling.
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useMinuteClock } from "../useMinuteClock"

describe("useMinuteClock — behavioral contracts", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("advances to the exact next wall-clock minute boundary on the first scheduled tick", () => {
    const start = Date.UTC(2026, 7, 9, 12, 0, 15, 300)
    const startMinute = Date.UTC(2026, 7, 9, 12, 0, 0)
    const nextMinute = Date.UTC(2026, 7, 9, 12, 1, 0)
    vi.setSystemTime(start)

    const { result, unmount } = renderHook(() => useMinuteClock(true))
    try {
      expect(result.current).toBe(startMinute)

      act(() => {
        vi.advanceTimersToNextTimer()
      })

      expect(Date.now()).toBe(nextMinute)
      expect(result.current).toBe(nextMinute)
    } finally {
      unmount()
    }
  })

  it("refreshes the shared snapshot when no subscribers are active", () => {
    const firstMinute = Date.UTC(2026, 7, 9, 12, 0, 0)
    const laterTime = Date.UTC(2026, 7, 9, 12, 5, 30)
    const laterMinute = Date.UTC(2026, 7, 9, 12, 5, 0)
    vi.setSystemTime(firstMinute)

    const first = renderHook(() => useMinuteClock(true))
    expect(first.result.current).toBe(firstMinute)
    first.unmount()

    vi.setSystemTime(laterTime)

    const disabled = renderHook(() => useMinuteClock(false))
    try {
      expect(disabled.result.current).toBe(laterMinute)
    } finally {
      disabled.unmount()
    }
  })

  it("serves the consistent shared snapshot to new readers while a subscription is active", () => {
    const startMinute = Date.UTC(2026, 7, 9, 12, 0, 0)
    const jumpedTime = Date.UTC(2026, 7, 9, 12, 5, 0)
    vi.setSystemTime(startMinute)

    const first = renderHook(() => useMinuteClock(true))
    let second: ReturnType<typeof renderHook<number, unknown>> | undefined
    try {
      expect(first.result.current).toBe(startMinute)

      vi.setSystemTime(jumpedTime)
      second = renderHook(() => useMinuteClock(true))

      expect(second.result.current).toBe(startMinute)
    } finally {
      second?.unmount()
      first.unmount()
    }
  })

  it("subscribes to minute ticks when enabled changes from false to true", () => {
    const startMinute = Date.UTC(2026, 7, 9, 12, 0, 0)
    const nextMinute = Date.UTC(2026, 7, 9, 12, 1, 0)
    vi.setSystemTime(startMinute)

    const { result, rerender, unmount } = renderHook(({ enabled }) => useMinuteClock(enabled), {
      initialProps: { enabled: false },
    })
    try {
      expect(result.current).toBe(startMinute)

      rerender({ enabled: true })

      act(() => {
        vi.advanceTimersToNextTimer()
      })

      expect(result.current).toBe(nextMinute)
    } finally {
      unmount()
    }
  })

  it("stops ticking and drops the shared timer when the last subscriber disables", () => {
    const startMinute = Date.UTC(2026, 7, 9, 12, 0, 0)
    const resumedTime = Date.UTC(2026, 7, 9, 12, 0, 40)
    const firstBoundary = Date.UTC(2026, 7, 9, 12, 1, 0)
    const jumpedTime = Date.UTC(2026, 7, 9, 12, 5, 0)
    vi.setSystemTime(startMinute)

    const { result, rerender, unmount } = renderHook(({ enabled }) => useMinuteClock(enabled), {
      initialProps: { enabled: true },
    })
    let second: ReturnType<typeof renderHook<number, unknown>> | undefined
    try {
      expect(result.current).toBe(startMinute)

      rerender({ enabled: false })

      act(() => {
        vi.advanceTimersByTime(120_000)
      })
      expect(result.current).toBe(startMinute)

      // Prove the timer scheduled by the disabled subscriber was actually cancelled:
      // re-arm at +40s so a leaked 60s timer would fire at +40s after the next boundary,
      // 20s before the active subscriber's real 60s tick.
      vi.setSystemTime(startMinute)
      rerender({ enabled: true })
      rerender({ enabled: false })

      vi.setSystemTime(resumedTime)
      second = renderHook(() => useMinuteClock(true))
      expect(second.result.current).toBe(startMinute)

      act(() => {
        vi.advanceTimersByTime(20_000)
      })
      expect(second.result.current).toBe(firstBoundary)

      vi.setSystemTime(jumpedTime)
      act(() => {
        vi.advanceTimersByTime(40_000)
      })
      expect(second.result.current).toBe(firstBoundary)
    } finally {
      second?.unmount()
      unmount()
    }
  })
})
