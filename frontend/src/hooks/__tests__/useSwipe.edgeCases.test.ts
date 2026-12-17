import { createElement } from "react"
import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useSwipe } from "../useSwipe"

type SurfaceProps = Parameters<typeof useSwipe>[0]

function SwipeSurface(props: SurfaceProps) {
  const handlers = useSwipe(props)
  return createElement("div", { ...handlers, "data-testid": "swipe-surface" })
}

function dispatchPointer(
  element: HTMLElement,
  type: "pointerDown" | "pointerUp",
  clientX: number,
  clientY: number,
  pointerId = 1
) {
  const event = createEvent[type](element, { clientX, clientY })
  Object.defineProperty(event, "pointerId", { value: pointerId, configurable: true })
  fireEvent(element, event)
}

describe("useSwipe boundary and update behavior", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-05-15T00:00:00Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("subtracts start y from end y so a horizontal swipe starting at non-zero y succeeds", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SwipeSurface, { onSwipeRight }))
    const surface = screen.getByTestId("swipe-surface")

    dispatchPointer(surface, "pointerDown", 20, 100)
    vi.advanceTimersByTime(50)
    dispatchPointer(surface, "pointerUp", 140, 105)

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("rejects an exact 45-degree diagonal movement where horizontal and vertical deltas are equal", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SwipeSurface, { onSwipeRight }))
    const surface = screen.getByTestId("swipe-surface")

    dispatchPointer(surface, "pointerDown", 10, 10)
    vi.advanceTimersByTime(50)
    dispatchPointer(surface, "pointerUp", 110, 110)

    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it("rejects a swipe whose duration equals the timeout and accepts one millisecond shorter", () => {
    const onSwipeRight = vi.fn()
    render(createElement(SwipeSurface, { onSwipeRight, timeout: 200 }))
    const surface = screen.getByTestId("swipe-surface")

    dispatchPointer(surface, "pointerDown", 0, 20)
    vi.advanceTimersByTime(200)
    dispatchPointer(surface, "pointerUp", 120, 20)
    expect(onSwipeRight).not.toHaveBeenCalled()

    dispatchPointer(surface, "pointerDown", 0, 20)
    vi.advanceTimersByTime(199)
    dispatchPointer(surface, "pointerUp", 120, 20)
    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("accepts a slow swipe whose horizontal distance exactly equals the threshold", () => {
    const onSwipeRight = vi.fn()
    render(
      createElement(SwipeSurface, { onSwipeRight, threshold: 50, timeout: 500, minVelocity: 0.3 })
    )
    const surface = screen.getByTestId("swipe-surface")

    // 50px in 250ms => velocity 0.2 px/ms (< minVelocity), distance === threshold
    dispatchPointer(surface, "pointerDown", 0, 20)
    vi.advanceTimersByTime(250)
    dispatchPointer(surface, "pointerUp", 50, 20)

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("accepts a short swipe whose velocity exactly equals minVelocity", () => {
    const onSwipeRight = vi.fn()
    render(
      createElement(SwipeSurface, { onSwipeRight, threshold: 100, timeout: 500, minVelocity: 0.5 })
    )
    const surface = screen.getByTestId("swipe-surface")

    // 50px in 100ms => velocity 0.5 px/ms === minVelocity, distance < threshold
    dispatchPointer(surface, "pointerDown", 0, 20)
    vi.advanceTimersByTime(100)
    dispatchPointer(surface, "pointerUp", 50, 20)

    expect(onSwipeRight).toHaveBeenCalledOnce()
  })

  it("uses updated callbacks and thresholds after rerender", () => {
    const firstRight = vi.fn()
    const secondRight = vi.fn()
    const { rerender } = render(
      createElement(SwipeSurface, {
        onSwipeRight: firstRight,
        threshold: 100,
        timeout: 500,
        minVelocity: 2,
      })
    )
    const surface = screen.getByTestId("swipe-surface")

    rerender(
      createElement(SwipeSurface, {
        onSwipeRight: secondRight,
        threshold: 40,
        timeout: 500,
        minVelocity: 2,
      })
    )

    dispatchPointer(surface, "pointerDown", 0, 10)
    vi.advanceTimersByTime(100)
    dispatchPointer(surface, "pointerUp", 50, 10)

    expect(firstRight).not.toHaveBeenCalled()
    expect(secondRight).toHaveBeenCalledOnce()
  })
})
