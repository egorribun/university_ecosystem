import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react"

import { useSwipeGesture } from "./useSwipeGesture"

/**
 * Tests for the touch-driven drawer-close gesture hook.
 *
 * The hook tracks a single finger's clientX delta from touchStart.
 * Movement is only recorded in the configured close direction
 * (positive delta when ``direction="right"``, negative when "left");
 * other directions are clamped to dragOffset=0. On touchEnd, if the
 * absolute delta exceeds ``threshold``, ``onSwipeClose`` fires.
 *
 * When ``enabled=false`` the hook becomes inert — no offset, no callback.
 */

const touch = (...positions: number[]) =>
  ({
    touches: positions.map((clientX) => ({ clientX })),
  }) as unknown as React.TouchEvent

describe("useSwipeGesture — disabled", () => {
  it("ignores all events when enabled=false", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({
        direction: "right",
        onSwipeClose,
        enabled: false,
      })
    )

    act(() => {
      result.current.handlers.onTouchStart(touch(100))
      result.current.handlers.onTouchMove(touch(300))
      result.current.handlers.onTouchEnd(touch())
    })

    expect(result.current.dragOffset).toBe(0)
    expect(result.current.isDragging).toBe(false)
    expect(onSwipeClose).not.toHaveBeenCalled()
  })
})

describe("useSwipeGesture — direction='right'", () => {
  it("records positive delta on rightward drag", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({
        direction: "right",
        onSwipeClose,
        enabled: true,
      })
    )

    act(() => {
      result.current.handlers.onTouchStart(touch(100))
    })
    expect(result.current.isDragging).toBe(true)

    act(() => {
      result.current.handlers.onTouchMove(touch(150))
    })
    expect(result.current.dragOffset).toBe(50)
  })

  it("ignores leftward drag (only close-direction movement counts)", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({
        direction: "right",
        onSwipeClose,
        enabled: true,
      })
    )

    act(() => {
      result.current.handlers.onTouchStart(touch(100))
    })
    act(() => {
      result.current.handlers.onTouchMove(touch(40)) // delta = -60
    })
    expect(result.current.dragOffset).toBe(0)
  })

  it("fires onSwipeClose past threshold and resets state", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({
        direction: "right",
        threshold: 80,
        onSwipeClose,
        enabled: true,
      })
    )

    // Each handler must run in its own act() block so the previous
    // setState (e.g. setIsDragging(true)) takes effect before the
    // next handler reads it from its closure.
    act(() => {
      result.current.handlers.onTouchStart(touch(0))
    })
    act(() => {
      result.current.handlers.onTouchMove(touch(120))
    })
    expect(result.current.dragOffset).toBe(120)

    act(() => {
      result.current.handlers.onTouchEnd(touch())
    })
    expect(onSwipeClose).toHaveBeenCalledOnce()
    expect(result.current.dragOffset).toBe(0)
    expect(result.current.isDragging).toBe(false)
  })

  it("does not fire below threshold; just resets", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({
        direction: "right",
        threshold: 80,
        onSwipeClose,
        enabled: true,
      })
    )

    act(() => {
      result.current.handlers.onTouchStart(touch(0))
    })
    act(() => {
      result.current.handlers.onTouchMove(touch(40))
    })
    act(() => {
      result.current.handlers.onTouchEnd(touch())
    })
    expect(onSwipeClose).not.toHaveBeenCalled()
    expect(result.current.dragOffset).toBe(0)
  })
})

describe("useSwipeGesture — direction='left'", () => {
  it("records negative delta on leftward drag", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({
        direction: "left",
        onSwipeClose,
        enabled: true,
      })
    )

    act(() => {
      result.current.handlers.onTouchStart(touch(200))
    })
    act(() => {
      result.current.handlers.onTouchMove(touch(50))
    })
    expect(result.current.dragOffset).toBe(-150)
  })

  it("fires onSwipeClose when |delta| exceeds threshold", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({
        direction: "left",
        threshold: 80,
        onSwipeClose,
        enabled: true,
      })
    )

    act(() => {
      result.current.handlers.onTouchStart(touch(200))
    })
    act(() => {
      result.current.handlers.onTouchMove(touch(50)) // delta = -150
    })
    act(() => {
      result.current.handlers.onTouchEnd(touch())
    })
    expect(onSwipeClose).toHaveBeenCalledOnce()
  })
})

describe("useSwipeGesture — empty touches list", () => {
  it("ignores touchStart with no touches", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({
        direction: "right",
        onSwipeClose,
        enabled: true,
      })
    )

    act(() => {
      result.current.handlers.onTouchStart({
        touches: [],
      } as unknown as React.TouchEvent)
    })
    expect(result.current.isDragging).toBe(false)
  })

  it("ignores touchMove with no touches after dragging starts", () => {
    const onSwipeClose = vi.fn()
    const { result } = renderHook(() =>
      useSwipeGesture({ direction: "right", onSwipeClose, enabled: true })
    )

    act(() => {
      result.current.handlers.onTouchStart(touch(100))
    })
    act(() => {
      result.current.handlers.onTouchMove({ touches: [] } as unknown as React.TouchEvent)
    })

    expect(result.current.dragOffset).toBe(0)
    expect(result.current.isDragging).toBe(true)
  })
})

describe("useSwipeGesture — returning to the starting point", () => {
  it.each([
    { direction: "right" as const, startX: 100, beyondThresholdX: 200 },
    { direction: "left" as const, startX: 200, beyondThresholdX: 100 },
  ])(
    "cancels a $direction close swipe that returns to its origin",
    ({ direction, startX, beyondThresholdX }) => {
      const onSwipeClose = vi.fn()
      const { result } = renderHook(() =>
        useSwipeGesture({ direction, threshold: 80, onSwipeClose, enabled: true })
      )

      act(() => result.current.handlers.onTouchStart(touch(startX)))
      act(() => result.current.handlers.onTouchMove(touch(beyondThresholdX)))
      expect(Math.abs(result.current.dragOffset)).toBeGreaterThan(80)

      act(() => result.current.handlers.onTouchMove(touch(startX)))
      expect(result.current.dragOffset).toBe(0)
      act(() => result.current.handlers.onTouchEnd(touch()))

      expect(onSwipeClose).not.toHaveBeenCalled()
      expect(result.current.isDragging).toBe(false)
    }
  )
})

describe("useSwipeGesture — cancellation when disabled", () => {
  it("clears an active drag when disabled before touchend and stays clear on reopen", () => {
    const onSwipeClose = vi.fn()
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useSwipeGesture({ direction: "right", threshold: 80, onSwipeClose, enabled }),
      { initialProps: { enabled: true } }
    )

    act(() => result.current.handlers.onTouchStart(touch(0)))
    act(() => result.current.handlers.onTouchMove(touch(120)))
    expect(result.current.dragOffset).toBe(120)
    expect(result.current.isDragging).toBe(true)

    // Closing the drawer can disable the hook without delivering touchend.
    rerender({ enabled: false })
    expect(result.current.dragOffset).toBe(0)
    expect(result.current.isDragging).toBe(false)

    rerender({ enabled: true })
    expect(result.current.dragOffset).toBe(0)
    expect(result.current.isDragging).toBe(false)
    expect(onSwipeClose).not.toHaveBeenCalled()
  })
})

describe("useSwipeGesture: reversing past the starting point", () => {
  it.each([
    { direction: "right" as const, startX: 100, beyondThresholdX: 200, pastOriginX: 99 },
    { direction: "left" as const, startX: 200, beyondThresholdX: 100, pastOriginX: 201 },
  ])(
    "cancels a $direction close swipe after it crosses 1px past its origin",
    ({ direction, startX, beyondThresholdX, pastOriginX }) => {
      const onSwipeClose = vi.fn()
      const { result } = renderHook(() =>
        useSwipeGesture({ direction, threshold: 80, onSwipeClose, enabled: true })
      )

      act(() => result.current.handlers.onTouchStart(touch(startX)))
      act(() => result.current.handlers.onTouchMove(touch(beyondThresholdX)))
      expect(Math.abs(result.current.dragOffset)).toBeGreaterThan(80)

      act(() => result.current.handlers.onTouchMove(touch(pastOriginX)))
      expect(result.current.dragOffset).toBe(0)

      act(() => result.current.handlers.onTouchEnd(touch()))
      expect(onSwipeClose).not.toHaveBeenCalled()
      expect(result.current.dragOffset).toBe(0)
      expect(result.current.isDragging).toBe(false)
    }
  )
})

describe("useSwipeGesture — browser cancellation", () => {
  it.each(["left", "right"] as const)("resets a cancelled %s drag without closing", (direction) => {
    const onSwipeClose = vi.fn()
    function Drawer() {
      const { handlers, dragOffset, isDragging } = useSwipeGesture({
        direction,
        onSwipeClose,
        enabled: true,
      })
      return createElement("div", {
        ...handlers,
        "data-testid": "drawer",
        "data-offset": dragOffset,
        "data-dragging": String(isDragging),
      })
    }
    render(createElement(Drawer))
    const drawer = screen.getByTestId("drawer")
    const start = { touches: [{ clientX: 200 }] }
    const moved = { touches: [{ clientX: direction === "right" ? 320 : 80 }] }

    fireEvent.touchStart(drawer, start)
    fireEvent.touchMove(drawer, moved)
    expect(Math.abs(Number(drawer.dataset.offset))).toBe(120)
    fireEvent.touchCancel(drawer)
    expect(drawer.dataset.offset).toBe("0")
    expect(drawer.dataset.dragging).toBe("false")
    expect(onSwipeClose).not.toHaveBeenCalled()

    fireEvent.touchMove(drawer, moved)
    fireEvent.touchEnd(drawer, { touches: [] })
    expect(onSwipeClose).not.toHaveBeenCalled()
    expect(drawer.dataset.offset).toBe("0")

    fireEvent.touchStart(drawer, start)
    fireEvent.touchMove(drawer, moved)
    fireEvent.touchEnd(drawer, { touches: [] })
    expect(onSwipeClose).toHaveBeenCalledOnce()
    expect(drawer.dataset.offset).toBe("0")
    expect(drawer.dataset.dragging).toBe("false")
  })
})

describe("useSwipeGesture — multi-touch", () => {
  it.each(["start", "move", "end"] as const)(
    "cancels the drag when touch%s first reveals a second contact",
    (phase) => {
      const onSwipeClose = vi.fn()
      function Drawer() {
        const { handlers, dragOffset, isDragging } = useSwipeGesture({
          direction: "right",
          onSwipeClose,
          enabled: true,
        })
        return createElement("div", {
          ...handlers,
          "data-testid": "drawer",
          "data-offset": dragOffset,
          "data-dragging": String(isDragging),
        })
      }
      render(createElement(Drawer))
      const drawer = screen.getByTestId("drawer")
      const first = { identifier: 1, clientX: 100 }
      const moved = { ...first, clientX: 220 }
      const second = { identifier: 2, clientX: 150 }

      fireEvent.touchStart(drawer, { touches: [first], changedTouches: [first] })
      fireEvent.touchMove(drawer, { touches: [moved], changedTouches: [moved] })
      expect(drawer.dataset.offset).toBe("120")

      if (phase === "start") {
        fireEvent.touchStart(drawer, { touches: [moved, second], changedTouches: [second] })
      } else if (phase === "move") {
        fireEvent.touchMove(drawer, { touches: [moved, second], changedTouches: [moved] })
      } else {
        fireEvent.touchEnd(drawer, { touches: [second], changedTouches: [moved] })
      }
      expect(onSwipeClose).not.toHaveBeenCalled()
      expect(drawer.dataset.offset).toBe("0")
      expect(drawer.dataset.dragging).toBe("false")

      if (phase !== "end") {
        if (phase === "start") {
          fireEvent.touchEnd(drawer, { touches: [moved], changedTouches: [second] })
        }
        const movedAgain = { ...moved, clientX: 340 }
        fireEvent.touchMove(drawer, { touches: [movedAgain], changedTouches: [movedAgain] })
        fireEvent.touchEnd(drawer, { touches: [], changedTouches: [movedAgain] })
        expect(onSwipeClose).not.toHaveBeenCalled()
      }

      fireEvent.touchStart(drawer, { touches: [first], changedTouches: [first] })
      fireEvent.touchMove(drawer, { touches: [moved], changedTouches: [moved] })
      fireEvent.touchEnd(drawer, { touches: [], changedTouches: [moved] })
      expect(onSwipeClose).toHaveBeenCalledOnce()
    }
  )
})

it("cancels a drag when another contact starts and ends on the backdrop", () => {
  const onSwipeClose = vi.fn()
  function Drawer() {
    const { handlers, dragOffset, isDragging } = useSwipeGesture({
      direction: "right",
      onSwipeClose,
      enabled: true,
    })
    return createElement(
      "div",
      null,
      createElement("button", { "data-testid": "backdrop" }),
      createElement("div", {
        ...handlers,
        "data-testid": "drawer",
        "data-offset": dragOffset,
        "data-dragging": String(isDragging),
      })
    )
  }

  render(createElement(Drawer))
  const drawer = screen.getByTestId("drawer")
  const backdrop = screen.getByTestId("backdrop")
  const first = { identifier: 1, target: drawer, clientX: 100 }
  const moved = { ...first, clientX: 220 }
  const second = { identifier: 2, target: backdrop, clientX: 20 }
  const movedSecond = { ...second, clientX: 60 }

  fireEvent.touchStart(drawer, { touches: [first], changedTouches: [first] })
  fireEvent.touchMove(drawer, { touches: [moved], changedTouches: [moved] })
  expect(drawer.dataset.offset).toBe("120")

  fireEvent.touchStart(backdrop, { touches: [moved, second], changedTouches: [second] })
  expect(drawer.dataset.offset).toBe("0")
  expect(drawer.dataset.dragging).toBe("false")
  fireEvent.touchMove(backdrop, { touches: [moved, movedSecond], changedTouches: [movedSecond] })
  fireEvent.touchEnd(backdrop, { touches: [moved], changedTouches: [movedSecond] })
  const movedAgain = { ...moved, clientX: 340 }
  fireEvent.touchMove(drawer, { touches: [movedAgain], changedTouches: [movedAgain] })
  fireEvent.touchEnd(drawer, { touches: [], changedTouches: [movedAgain] })

  expect(onSwipeClose).not.toHaveBeenCalled()
  expect(drawer.dataset.offset).toBe("0")
  expect(drawer.dataset.dragging).toBe("false")

  fireEvent.touchStart(drawer, { touches: [first], changedTouches: [first] })
  fireEvent.touchMove(drawer, { touches: [moved], changedTouches: [moved] })
  fireEvent.touchEnd(drawer, { touches: [], changedTouches: [moved] })
  expect(onSwipeClose).toHaveBeenCalledOnce()
})

it("removes the document contact listener when disabled and unmounted", () => {
  const add = vi.spyOn(document, "addEventListener")
  const remove = vi.spyOn(document, "removeEventListener")
  try {
    const { rerender, unmount } = renderHook(
      ({ enabled }) => useSwipeGesture({ direction: "right", onSwipeClose: vi.fn(), enabled }),
      { initialProps: { enabled: true } }
    )
    const first = add.mock.calls.find(([type]) => type === "touchstart")
    expect(first).toBeDefined()
    expect(first?.[2]).toEqual({ capture: true, passive: true })

    rerender({ enabled: false })
    expect(remove).toHaveBeenCalledWith("touchstart", first?.[1], true)

    add.mockClear()
    rerender({ enabled: true })
    const second = add.mock.calls.find(([type]) => type === "touchstart")
    expect(second).toBeDefined()
    unmount()
    expect(remove).toHaveBeenCalledWith("touchstart", second?.[1], true)
  } finally {
    add.mockRestore()
    remove.mockRestore()
  }
})
