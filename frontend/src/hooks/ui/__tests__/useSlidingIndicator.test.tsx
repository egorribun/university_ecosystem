import { act, renderHook } from "@testing-library/react"
import type { RefObject } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useSlidingIndicator } from "@/hooks/ui/useSlidingIndicator"

describe("useSlidingIndicator", () => {
  let resizeCallback: ResizeObserverCallback
  const observe = vi.fn()
  const disconnect = vi.fn()

  beforeEach(() => {
    observe.mockReset()
    disconnect.mockReset()
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback
        }
        observe = observe
        disconnect = disconnect
        unobserve = vi.fn()
      }
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("returns null without a container or active key", () => {
    const emptyRef = { current: null } as RefObject<HTMLElement | null>
    const { result, rerender } = renderHook(
      ({ keyValue }) => useSlidingIndicator(emptyRef, keyValue),
      { initialProps: { keyValue: "first" as string | null } }
    )
    expect(result.current).toBeNull()

    const container = document.createElement("div")
    emptyRef.current = container
    rerender({ keyValue: null })
    expect(result.current).toBeNull()
  })

  it("measures the active item, reacts to resize, and clears a missing target", () => {
    const container = document.createElement("div")
    const first = document.createElement("button")
    first.dataset.tabKey = "first"
    container.appendChild(first)
    container.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 300, height: 50 }) as DOMRect
    first.getBoundingClientRect = () => ({ left: 40, top: 25, width: 80, height: 32 }) as DOMRect
    const ref = { current: container } as RefObject<HTMLElement | null>

    const { result, rerender, unmount } = renderHook(
      ({ keyValue }) => useSlidingIndicator(ref, keyValue),
      { initialProps: { keyValue: "first" } }
    )
    expect(result.current).toEqual({ left: 30, top: 5, width: 80, height: 32 })
    expect(observe).toHaveBeenCalledWith(first)
    expect(observe).toHaveBeenCalledWith(container)

    first.getBoundingClientRect = () => ({ left: 55, top: 30, width: 90, height: 36 }) as DOMRect
    act(() => resizeCallback([], {} as ResizeObserver))
    expect(result.current).toEqual({ left: 45, top: 10, width: 90, height: 36 })

    rerender({ keyValue: "missing" })
    expect(result.current).toBeNull()
    unmount()
    expect(disconnect).toHaveBeenCalled()
  })

  it("measures from the padding box that an absolute indicator is positioned against", () => {
    // `left-0 top-0` places the indicator at the container's padding edge,
    // inside its border, so the border must not be counted a second time.
    const container = document.createElement("div")
    const target = document.createElement("button")
    target.dataset.tabKey = "active"
    container.appendChild(target)
    Object.defineProperty(container, "clientLeft", { configurable: true, value: 1 })
    Object.defineProperty(container, "clientTop", { configurable: true, value: 2 })
    container.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 300, height: 50 }) as DOMRect
    target.getBoundingClientRect = () => ({ left: 15, top: 25, width: 80, height: 32 }) as DOMRect
    const ref = { current: container } as RefObject<HTMLElement | null>

    const { result } = renderHook(() => useSlidingIndicator(ref, "active"))

    expect(result.current).toEqual({ left: 4, top: 3, width: 80, height: 32 })
  })

  it("handles active keys with quotes, brackets, or spaces safely", () => {
    const specialKey = 'tab-"one" [1]\\x'
    const container = document.createElement("div")
    const target = document.createElement("button")
    target.setAttribute("data-tab-key", specialKey)
    container.appendChild(target)
    container.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 40 }) as DOMRect
    target.getBoundingClientRect = () => ({ left: 12, top: 4, width: 60, height: 24 }) as DOMRect
    const ref = { current: container } as RefObject<HTMLElement | null>

    const { result } = renderHook(() => useSlidingIndicator(ref, specialKey))
    expect(result.current).toEqual({ left: 12, top: 4, width: 60, height: 24 })
  })

  it.each([
    {
      label: "CSS.escape present",
      cssGlobal: { escape: vi.fn((v: string) => v.replace(/([^\w-])/g, "\\$1")) },
    },
    { label: "CSS without escape", cssGlobal: {} },
    { label: "CSS undefined", cssGlobal: undefined },
  ])("escapes attribute selectors cleanly when $label", ({ cssGlobal }) => {
    vi.stubGlobal("CSS", cssGlobal)
    const container = document.createElement("div")
    const target = document.createElement("button")
    target.setAttribute("data-custom:key", "item-1")
    container.appendChild(target)
    container.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 40 }) as DOMRect
    target.getBoundingClientRect = () => ({ left: 10, top: 6, width: 50, height: 20 }) as DOMRect
    const ref = { current: container } as RefObject<HTMLElement | null>

    const { result } = renderHook(() => useSlidingIndicator(ref, "item-1", "data-custom:key"))
    expect(result.current).toEqual({ left: 10, top: 6, width: 50, height: 20 })
    if (cssGlobal && "escape" in cssGlobal) {
      expect(cssGlobal.escape).toHaveBeenCalledWith("data-custom:key")
    }
  })

  it("remeasures on window resize, clears on null key, and detaches resize on cleanup", () => {
    const container = document.createElement("div")
    const first = document.createElement("button")
    first.dataset.tabKey = "first"
    container.appendChild(first)
    container.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 300, height: 50 }) as DOMRect
    first.getBoundingClientRect = () => ({ left: 40, top: 25, width: 80, height: 32 }) as DOMRect
    const ref = { current: container } as RefObject<HTMLElement | null>

    const { result, rerender } = renderHook(({ keyValue }) => useSlidingIndicator(ref, keyValue), {
      initialProps: { keyValue: "first" as string | null },
    })
    expect(result.current).toEqual({ left: 30, top: 5, width: 80, height: 32 })

    first.getBoundingClientRect = () => ({ left: 60, top: 28, width: 96, height: 34 }) as DOMRect
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(result.current).toEqual({ left: 50, top: 8, width: 96, height: 34 })

    rerender({ keyValue: null })
    expect(result.current).toBeNull()

    // After clearing activeKey, resize events must no longer restore a stale rect.
    first.getBoundingClientRect = () => ({ left: 70, top: 30, width: 100, height: 36 }) as DOMRect
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(result.current).toBeNull()
  })
})
