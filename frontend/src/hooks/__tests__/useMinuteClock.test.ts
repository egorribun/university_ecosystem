import { act, renderHook } from "@testing-library/react"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useMinuteClock } from "../useMinuteClock"

const START = "2026-08-09T12:00:00.000Z"

describe("useMinuteClock", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("starts at the current time and advances once per minute", () => {
    const { result } = renderHook(() => useMinuteClock())
    expect(result.current).toBe(Date.parse(START))

    // The first timer must fire exactly on the next minute boundary, not before it.
    act(() => {
      vi.advanceTimersToNextTimer()
    })
    expect(Date.now()).toBe(Date.parse("2026-08-09T12:01:00.000Z"))
    expect(result.current).toBe(Date.parse("2026-08-09T12:01:00.000Z"))

    act(() => {
      vi.advanceTimersByTime(59_999)
    })
    expect(result.current).toBe(Date.parse("2026-08-09T12:01:00.000Z"))

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current).toBe(Date.parse("2026-08-09T12:02:00.000Z"))
  })

  it("ticks at wall-clock minute boundaries rather than 60 s after subscribing", () => {
    vi.setSystemTime(new Date("2026-08-09T12:00:45.000Z"))
    const { result, unmount } = renderHook(() => useMinuteClock())
    expect(result.current).toBe(Date.parse(START))

    act(() => {
      vi.advanceTimersByTime(14_999)
    })
    expect(result.current).toBe(Date.parse(START))

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current).toBe(Date.parse("2026-08-09T12:01:00.000Z"))

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(result.current).toBe(Date.parse("2026-08-09T12:02:00.000Z"))
    unmount()
  })

  it("stops its timer when the component unmounts", () => {
    const timersBefore = vi.getTimerCount()
    const { unmount } = renderHook(() => useMinuteClock())
    expect(vi.getTimerCount()).toBe(timersBefore + 1)

    unmount()

    expect(vi.getTimerCount()).toBe(timersBefore)
  })

  it("floors SSR timestamps to the minute boundary so server and hydration match sub-minute", () => {
    function Probe() {
      return createElement("span", null, useMinuteClock())
    }

    vi.setSystemTime(new Date("2026-08-09T12:00:10.000Z"))
    const first = renderToString(createElement(Probe))
    vi.setSystemTime(new Date("2026-08-09T12:00:55.000Z"))
    const second = renderToString(createElement(Probe))

    expect(first).toBe(`<span>${Date.parse("2026-08-09T12:00:00.000Z")}</span>`)
    expect(second).toBe(first)
  })

  it("shares a single timer across concurrent subscribers and stops only after the last unmounts", () => {
    const timersBefore = vi.getTimerCount()
    const first = renderHook(() => useMinuteClock())
    const second = renderHook(() => useMinuteClock())

    expect(vi.getTimerCount()).toBe(timersBefore + 1)
    expect(first.result.current).toBe(Date.parse(START))
    expect(second.result.current).toBe(Date.parse(START))

    first.unmount()
    expect(vi.getTimerCount()).toBe(timersBefore + 1)

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(second.result.current).toBe(Date.parse("2026-08-09T12:01:00.000Z"))
    expect(vi.getTimerCount()).toBe(timersBefore + 1)

    second.unmount()
    expect(vi.getTimerCount()).toBe(timersBefore)
  })

  it("skips notifying subscribers when the interval fires within the same minute", () => {
    let renderCount = 0
    const { result, unmount } = renderHook(() => {
      renderCount += 1
      return useMinuteClock()
    })
    const initialRenders = renderCount
    expect(result.current).toBe(Date.parse(START))

    act(() => {
      vi.advanceTimersByTime(30_000)
      vi.setSystemTime(new Date("2026-08-09T12:00:05.000Z"))
      vi.advanceTimersByTime(30_000)
    })

    expect(result.current).toBe(Date.parse(START))
    expect(renderCount).toBe(initialRenders)
    unmount()
  })

  it("uses a no-op subscription when disabled", () => {
    const timersBefore = vi.getTimerCount()
    const { result, unmount } = renderHook(() => useMinuteClock(false))

    expect(result.current).toBe(Date.parse(START))
    expect(vi.getTimerCount()).toBe(timersBefore)

    act(() => {
      vi.advanceTimersByTime(120_000)
    })
    expect(result.current).toBe(Date.parse(START))

    unmount()
    expect(vi.getTimerCount()).toBe(timersBefore)
  })
})
