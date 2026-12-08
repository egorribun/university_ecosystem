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
})
