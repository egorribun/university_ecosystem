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

    act(() => {
      vi.advanceTimersByTime(59_999)
    })
    expect(result.current).toBe(Date.parse(START))

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current).toBe(Date.parse("2026-08-09T12:01:00.000Z"))
  })

  it("stops its timer when the component unmounts", () => {
    const clearSpy = vi.spyOn(window, "clearInterval")
    const { unmount } = renderHook(() => useMinuteClock())

    unmount()

    expect(clearSpy).toHaveBeenCalledOnce()
    clearSpy.mockRestore()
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
    const setSpy = vi.spyOn(window, "setInterval")
    const clearSpy = vi.spyOn(window, "clearInterval")
    const first = renderHook(() => useMinuteClock())
    const second = renderHook(() => useMinuteClock())

    expect(setSpy).toHaveBeenCalledOnce()
    expect(first.result.current).toBe(Date.parse(START))
    expect(second.result.current).toBe(Date.parse(START))

    first.unmount()
    expect(clearSpy).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(second.result.current).toBe(Date.parse("2026-08-09T12:01:00.000Z"))

    second.unmount()
    expect(clearSpy).toHaveBeenCalledOnce()
    setSpy.mockRestore()
    clearSpy.mockRestore()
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
    const setSpy = vi.spyOn(window, "setInterval")
    const clearSpy = vi.spyOn(window, "clearInterval")
    const { result, unmount } = renderHook(() => useMinuteClock(false))

    expect(result.current).toBe(Date.parse(START))
    expect(setSpy).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(120_000)
    })
    expect(result.current).toBe(Date.parse(START))

    unmount()
    expect(clearSpy).not.toHaveBeenCalled()
    setSpy.mockRestore()
    clearSpy.mockRestore()
  })
})
