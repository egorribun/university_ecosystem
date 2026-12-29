import { cleanup, render } from "@testing-library/react"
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

describe("useReadingProgressBar edge cases", () => {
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

  it("attaches the scroll listener when skipWhenCssSupported is true and CSS is undefined", () => {
    vi.stubGlobal("CSS", undefined)
    const { getByTestId } = render(<ProgressProbe skipWhenCssSupported={true} />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(bar.style.transform).toBe("scaleX(0.5)")
  })

  it("attaches the scroll listener when CSS.supports is not a function", () => {
    vi.stubGlobal("CSS", {})
    const { getByTestId } = render(<ProgressProbe skipWhenCssSupported={true} />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(bar.style.transform).toBe("scaleX(0.5)")
  })

  it("does not call cancelAnimationFrame on unmount when no scroll occurred", () => {
    const { unmount } = render(<ProgressProbe />)

    unmount()

    expect(cafSpy).not.toHaveBeenCalled()
  })

  it("clears the pending frame handle after running and ignores scrolls after unmount", () => {
    const { getByTestId, unmount } = render(<ProgressProbe />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(bar.style.transform).toBe("scaleX(0.5)")

    unmount()
    expect(cafSpy).not.toHaveBeenCalled()

    window.dispatchEvent(new Event("scroll"))
    expect(rafSpy).toHaveBeenCalledTimes(1)
  })

  it("cancels a pending animation frame with handle 0 on unmount", () => {
    nextFrameId = 0
    const { unmount } = render(<ProgressProbe />)

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 200 })
    window.dispatchEvent(new Event("scroll"))
    expect(frames.has(0)).toBe(true)

    unmount()

    expect(cafSpy).toHaveBeenCalledWith(0)
    expect(frames.size).toBe(0)
  })

  it("computes scaleX(1) when max scrollable height is exactly 1px", () => {
    const { getByTestId } = render(<ProgressProbe />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 401, innerHeight: 400, scrollY: 1 })
    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(bar.style.transform).toBe("scaleX(1)")
  })

  it("stops tracking and cancels pending work when skipWhenCssSupported becomes true", () => {
    vi.stubGlobal("CSS", { supports: vi.fn(() => true) })
    const { getByTestId, rerender } = render(<ProgressProbe skipWhenCssSupported={false} />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))
    expect(frames.size).toBe(1)

    rerender(<ProgressProbe skipWhenCssSupported={true} />)

    expect(cafSpy).toHaveBeenCalledTimes(1)
    expect(frames.size).toBe(0)

    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(bar.style.transform).toBe("")
  })

  it("starts tracking when skipWhenCssSupported becomes false", () => {
    vi.stubGlobal("CSS", { supports: vi.fn(() => true) })
    const { getByTestId, rerender } = render(<ProgressProbe skipWhenCssSupported={true} />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))
    expect(rafSpy).not.toHaveBeenCalled()

    rerender(<ProgressProbe skipWhenCssSupported={false} />)
    window.dispatchEvent(new Event("scroll"))
    flushFrames()

    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(bar.style.transform).toBe("scaleX(0.5)")
  })

  it("keeps the pending frame when options changes from undefined to false", () => {
    const { getByTestId, rerender } = render(<ProgressProbe />)
    const bar = getByTestId("progress-bar")

    setScrollMetrics({ scrollHeight: 1000, innerHeight: 400, scrollY: 300 })
    window.dispatchEvent(new Event("scroll"))
    expect(frames.size).toBe(1)

    rerender(<ProgressProbe skipWhenCssSupported={false} />)

    expect(cafSpy).not.toHaveBeenCalled()
    flushFrames()
    expect(bar.style.transform).toBe("scaleX(0.5)")
  })
})
