import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useResendCountdown } from "./useResendCountdown"

const NOW = new Date("2026-12-13T12:00:00Z")

describe("useResendCountdown", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([undefined, null, "", "not a date"])("is 0 without a usable deadline (%s)", (value) => {
    const { result } = renderHook(() => useResendCountdown(value))

    expect(result.current).toBe(0)
  })

  it("is 0 once the deadline has passed", () => {
    const { result } = renderHook(() => useResendCountdown("2026-12-13T11:59:00Z"))

    expect(result.current).toBe(0)
  })

  it("counts the remaining seconds down to 0", () => {
    const { result } = renderHook(() => useResendCountdown("2026-12-13T12:00:03Z"))
    expect(result.current).toBe(3)

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current).toBe(2)

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current).toBe(1)

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current).toBe(0)
  })

  it("measures a new deadline from the current time", () => {
    const { result, rerender } = renderHook(({ at }) => useResendCountdown(at), {
      initialProps: { at: "2026-12-13T12:00:01Z" as string | null },
    })
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(result.current).toBe(0)

    rerender({ at: "2026-12-13T12:00:35Z" })

    expect(result.current).toBe(30)
  })

  it("stops its timer on unmount", () => {
    const { unmount } = renderHook(() => useResendCountdown("2026-12-13T12:00:30Z"))

    unmount()

    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not schedule a timer when the countdown is at 0", () => {
    const { result: idleResult } = renderHook(() => useResendCountdown(null))
    expect(idleResult.current).toBe(0)
    expect(vi.getTimerCount()).toBe(0)

    const { result } = renderHook(() => useResendCountdown("2026-12-13T12:00:01Z"))
    expect(result.current).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    act(() => {
      vi.advanceTimersByTime(1000)
    })

    expect(result.current).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
