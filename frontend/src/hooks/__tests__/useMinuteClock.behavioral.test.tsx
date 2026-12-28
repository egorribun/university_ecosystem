// Behavioral tests for useMinuteClock minute-boundary scheduling and snapshot freshness.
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

    const { result, unmount } = renderHook(() => useMinuteClock())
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

    const first = renderHook(() => useMinuteClock())
    expect(first.result.current).toBe(firstMinute)
    first.unmount()

    vi.setSystemTime(laterTime)

    const next = renderHook(() => useMinuteClock())
    try {
      expect(next.result.current).toBe(laterMinute)
    } finally {
      next.unmount()
    }
  })

  it("serves the consistent shared snapshot to new readers while a subscription is active", () => {
    const startMinute = Date.UTC(2026, 7, 9, 12, 0, 0)
    const jumpedTime = Date.UTC(2026, 7, 9, 12, 5, 0)
    vi.setSystemTime(startMinute)

    const first = renderHook(() => useMinuteClock())
    let second: ReturnType<typeof renderHook<number, unknown>> | undefined
    try {
      expect(first.result.current).toBe(startMinute)

      vi.setSystemTime(jumpedTime)
      second = renderHook(() => useMinuteClock())

      expect(second.result.current).toBe(startMinute)
    } finally {
      second?.unmount()
      first.unmount()
    }
  })
})
