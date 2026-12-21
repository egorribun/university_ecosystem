import { createElement, useEffect, useRef } from "react"
import { createEvent, fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { useSwipeGesture } from "../useSwipeGesture"

type DrawerProps = {
  direction?: "left" | "right"
  threshold?: number
  onSwipeClose: () => void
  enabled: boolean
  withBackdrop?: boolean
  startTouchOnEnable?: boolean
}

function ChildAutoTouch({
  drawerRef,
  active,
}: {
  drawerRef: React.RefObject<HTMLDivElement | null>
  active: boolean
}) {
  useEffect(() => {
    if (active && drawerRef.current) {
      const event = createEvent.touchStart(drawerRef.current, { touches: [{ clientX: 100 }] })
      drawerRef.current.dispatchEvent(event)
    }
  }, [active, drawerRef])
  return null
}

function Drawer({
  direction = "right",
  threshold = 80,
  onSwipeClose,
  enabled,
  withBackdrop = false,
  startTouchOnEnable = false,
}: DrawerProps) {
  const drawerRef = useRef<HTMLDivElement | null>(null)
  const { handlers, dragOffset, isDragging } = useSwipeGesture({
    direction,
    threshold,
    onSwipeClose,
    enabled,
  })

  const drawerNode = createElement(
    "div",
    {
      ...handlers,
      ref: drawerRef,
      "data-testid": "drawer",
      "data-offset": String(dragOffset),
      "data-dragging": String(isDragging),
    },
    startTouchOnEnable ? createElement(ChildAutoTouch, { drawerRef, active: enabled }) : null
  )

  if (!withBackdrop) return drawerNode
  return createElement(
    "div",
    null,
    createElement("button", { type: "button", "data-testid": "backdrop" }),
    drawerNode
  )
}

describe("useSwipeGesture edge cases", () => {
  it("does not enter dragging state on touchStart when disabled", () => {
    const onSwipeClose = vi.fn()
    render(createElement(Drawer, { onSwipeClose, enabled: false }))
    const drawer = screen.getByTestId("drawer")

    fireEvent.touchStart(drawer, { touches: [{ clientX: 100 }] })

    expect(drawer.dataset.dragging).toBe("false")
    expect(drawer.dataset.offset).toBe("0")
  })

  it("does not cancel a touch initiated during the commit that enables the gesture", () => {
    const onSwipeClose = vi.fn()
    const { rerender } = render(
      createElement(Drawer, { onSwipeClose, enabled: false, startTouchOnEnable: true })
    )
    const drawer = screen.getByTestId("drawer")
    expect(drawer.dataset.dragging).toBe("false")

    rerender(createElement(Drawer, { onSwipeClose, enabled: true, startTouchOnEnable: true }))
    expect(drawer.dataset.dragging).toBe("true")
  })

  it("activates onTouchStart after transitioning from disabled to enabled", () => {
    const onSwipeClose = vi.fn()
    const { rerender } = render(createElement(Drawer, { onSwipeClose, enabled: false }))
    const drawer = screen.getByTestId("drawer")

    rerender(createElement(Drawer, { onSwipeClose, enabled: true }))
    fireEvent.touchStart(drawer, { touches: [{ clientX: 100 }] })
    expect(drawer.dataset.dragging).toBe("true")

    fireEvent.touchMove(drawer, { touches: [{ clientX: 220 }] })
    expect(drawer.dataset.offset).toBe("120")

    fireEvent.touchEnd(drawer, { touches: [] })
    expect(onSwipeClose).toHaveBeenCalledOnce()
  })

  it("keeps an active drag intact when a single-contact document touchstart fires on the backdrop", () => {
    const onSwipeClose = vi.fn()
    render(createElement(Drawer, { onSwipeClose, enabled: true, withBackdrop: true }))
    const drawer = screen.getByTestId("drawer")
    const backdrop = screen.getByTestId("backdrop")

    fireEvent.touchStart(drawer, { touches: [{ clientX: 100 }] })
    fireEvent.touchMove(drawer, { touches: [{ clientX: 220 }] })
    expect(drawer.dataset.offset).toBe("120")
    expect(drawer.dataset.dragging).toBe("true")

    fireEvent.touchStart(backdrop, { touches: [{ clientX: 20 }] })
    expect(drawer.dataset.offset).toBe("120")
    expect(drawer.dataset.dragging).toBe("true")

    fireEvent.touchEnd(drawer, { touches: [] })
    expect(onSwipeClose).toHaveBeenCalledOnce()
  })

  it("cancels an active drag inside onTouchStart on multi-touch even without document propagation", () => {
    const onSwipeClose = vi.fn()
    const detachedContainer = document.createElement("div")
    const { unmount } = render(createElement(Drawer, { onSwipeClose, enabled: true }), {
      container: detachedContainer,
    })

    try {
      const drawer = within(detachedContainer).getByTestId("drawer")
      fireEvent.touchStart(drawer, { touches: [{ clientX: 100 }] })
      fireEvent.touchMove(drawer, { touches: [{ clientX: 220 }] })
      expect(drawer.dataset.offset).toBe("120")
      expect(drawer.dataset.dragging).toBe("true")

      fireEvent.touchStart(drawer, { touches: [{ clientX: 220 }, { clientX: 150 }] })
      expect(drawer.dataset.offset).toBe("0")
      expect(drawer.dataset.dragging).toBe("false")
      expect(onSwipeClose).not.toHaveBeenCalled()
    } finally {
      unmount()
    }
  })

  it("requires drag distance strictly greater than threshold to close", () => {
    const onSwipeClose = vi.fn()
    render(
      createElement(Drawer, { direction: "right", threshold: 80, onSwipeClose, enabled: true })
    )
    const drawer = screen.getByTestId("drawer")

    // Exactly at threshold (80px) must not close
    fireEvent.touchStart(drawer, { touches: [{ clientX: 100 }] })
    fireEvent.touchMove(drawer, { touches: [{ clientX: 180 }] })
    expect(drawer.dataset.offset).toBe("80")
    fireEvent.touchEnd(drawer, { touches: [] })
    expect(onSwipeClose).not.toHaveBeenCalled()

    // 1px past threshold (81px) must close
    fireEvent.touchStart(drawer, { touches: [{ clientX: 100 }] })
    fireEvent.touchMove(drawer, { touches: [{ clientX: 181 }] })
    fireEvent.touchEnd(drawer, { touches: [] })
    expect(onSwipeClose).toHaveBeenCalledOnce()
  })
})
