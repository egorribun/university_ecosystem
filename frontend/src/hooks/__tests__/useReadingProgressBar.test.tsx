import { cleanup, render, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useReadingProgressBar } from "@/hooks/useReadingProgressBar"

function ProgressProbe({ skipWhenCssSupported }: { skipWhenCssSupported?: boolean }) {
  const progressRef = useReadingProgressBar(
    skipWhenCssSupported === undefined ? undefined : { skipWhenCssSupported }
  )
  return <div data-testid="progress-bar" ref={progressRef} />
}

function setScrollMetrics({
  scrollHeight,
  innerHeight,
  scrollY,
}: {
  scrollHeight: number
  innerHeight: number
  scrollY: number
}) {
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    value: scrollHeight,
  })
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: innerHeight,
  })
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    value: scrollY,
  })
}

describe("useReadingProgressBar", () => {
  let frames: Map<number, FrameRequestCallback>
  let nextFrameId: number
  let rafSpy: ReturnType<typeof vi.spyOn>
  let cafSpy: ReturnType<typeof vi.spyOn>

  function flushFrames() {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) {
      callback(0)
    }
  }

  beforeEach(() => {
    frames = new Map()
    nextFrameId = 1
    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 0 })

    vi.stubGlobal("CSS", {
      supports: vi.fn(() => false),
    })

    rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextFrameId++
      frames.set(id, cb)
      return id
    })
    cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id)
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("updates scaleX on scroll and coalesces multiple scrolls before rAF runs", () => {
    const { getByTestId } = render(<ProgressProbe />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 150 })
    window.dispatchEvent(new Event("scroll"))

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))

    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(bar.style.transform).toBe("")

    flushFrames()
    expect(bar.style.transform).toBe("scaleX(0.5)")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 450 })
    window.dispatchEvent(new Event("scroll"))
    expect(rafSpy).toHaveBeenCalledTimes(2)

    flushFrames()
    expect(bar.style.transform).toBe("scaleX(0.75)")
  })

  it("clamps progress at scaleX(1) when scrollY exceeds max", () => {
    const { getByTestId } = render(<ProgressProbe />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 900 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(bar.style.transform).toBe("scaleX(1)")
  })

  it("sets scaleX(0) when max scrollable height is zero or negative", () => {
    const { getByTestId } = render(<ProgressProbe />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 400, innerHeight: 400, scrollY: 50 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()
    expect(bar.style.transform).toBe("scaleX(0)")

    setScrollMetrics({ scrollHeight: 300, innerHeight: 500, scrollY: 10 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()
    expect(bar.style.transform).toBe("scaleX(0)")
  })

  it("handles a null progressRef.current without throwing", () => {
    const { result } = renderHook(() => useReadingProgressBar())
    expect(result.current.current).toBeNull()

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))

    expect(() => flushFrames()).not.toThrow()
  })

  it("cancels a pending rAF and removes the scroll listener on unmount", () => {
    const removeSpy = vi.spyOn(window, "removeEventListener")
    const { unmount } = render(<ProgressProbe />)

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 200 })
    window.dispatchEvent(new Event("scroll"))
    expect(frames.size).toBe(1)

    unmount()

    expect(removeSpy).toHaveBeenCalledWith("scroll", expect.any(Function))
    expect(cafSpy).toHaveBeenCalledTimes(1)
    expect(frames.size).toBe(0)
  })

  it("skips attaching scroll listener when skipWhenCssSupported is true and CSS supports scroll timeline", () => {
    const supports = vi.fn(() => true)
    vi.stubGlobal("CSS", { supports })
    const addSpy = vi.spyOn(window, "addEventListener")

    render(<ProgressProbe skipWhenCssSupported={true} />)

    expect(supports).toHaveBeenCalledWith("animation-timeline", "scroll()")
    expect(addSpy.mock.calls.filter(([type]) => String(type) === "scroll")).toHaveLength(0)
  })

  it("attaches passive scroll listener when skipWhenCssSupported is true and CSS lacks support", () => {
    const supports = vi.fn(() => false)
    vi.stubGlobal("CSS", { supports })
    const addSpy = vi.spyOn(window, "addEventListener")

    const { getByTestId } = render(<ProgressProbe skipWhenCssSupported={true} />)
    const bar = getByTestId("progress-bar")

    expect(supports).toHaveBeenCalledWith("animation-timeline", "scroll()")
    expect(addSpy).toHaveBeenCalledWith("scroll", expect.any(Function), { passive: true })

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(bar.style.transform).toBe("scaleX(0.5)")
  })

  it("attaches scroll listener by default even when CSS supports scroll timeline", () => {
    const supports = vi.fn(() => true)
    vi.stubGlobal("CSS", { supports })
    const addSpy = vi.spyOn(window, "addEventListener")

    const { getByTestId } = render(<ProgressProbe />)
    const bar = getByTestId("progress-bar")

    expect(addSpy).toHaveBeenCalledWith("scroll", expect.any(Function), { passive: true })

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(bar.style.transform).toBe("scaleX(0.5)")
  })
})
