import { Activity, type ReactNode } from "react"
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppShellProvider, useAppShell } from "@/contexts/AppShellContext"

const wrapper = ({ children }: { children: ReactNode }) => (
  <AppShellProvider>{children}</AppShellProvider>
)

const createMediaQueryList = (media: string, matches: boolean): MediaQueryList => ({
  matches,
  media,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
})

const createScrollElement = ({
  tag = "div",
  id,
  dataScrollRoot = false,
  overflowY,
  scrollHeight,
  clientHeight,
  scrollTop = 0,
  scrollTo,
}: {
  tag?: "div" | "main"
  id?: string
  dataScrollRoot?: boolean
  overflowY: string
  scrollHeight: number
  clientHeight: number
  scrollTop?: number
  scrollTo?: () => void
}) => {
  const element = document.createElement(tag)
  if (id) element.id = id
  if (dataScrollRoot) element.setAttribute("data-scroll-root", "")
  element.style.overflowY = overflowY
  Object.defineProperty(element, "scrollHeight", { value: scrollHeight, configurable: true })
  Object.defineProperty(element, "clientHeight", { value: clientHeight, configurable: true })
  Object.defineProperty(element, "scrollTop", {
    value: scrollTop,
    writable: true,
    configurable: true,
  })
  const scrollToSpy = vi.fn(scrollTo)
  Object.defineProperty(element, "scrollTo", { value: scrollToSpy, configurable: true })
  document.body.appendChild(element)
  return { element, scrollToSpy }
}

describe("AppShellContext — edge behaviors", () => {
  const createdElements: HTMLElement[] = []

  const trackElement = <T extends { element: HTMLElement }>(created: T): T => {
    createdElements.push(created.element)
    return created
  }

  beforeEach(() => {
    document.body.removeAttribute("class")
    document.body.style.overflow = ""
    window.sessionStorage.clear()
  })

  afterEach(() => {
    for (const element of createdElements) {
      element.remove()
    }
    createdElements.length = 0
    vi.restoreAllMocks()
    document.body.removeAttribute("class")
    document.body.style.overflow = ""
    window.sessionStorage.clear()
  })

  it("leaves body overflow untouched on initial mount before any overlay locks scrolling", () => {
    document.body.style.overflow = "auto"

    renderHook(() => useAppShell(), { wrapper })

    expect(document.body.style.overflow).toBe("auto")
  })

  it("does not re-run the overlay effect when another overlay keeps the same aggregated status", () => {
    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.setOverlayState("modal-a", { blurred: true, scrollLocked: false })
    })
    expect(document.body.matches(".blurred")).toBe(true)

    document.body.removeAttribute("class")
    expect(document.body.matches(".blurred")).toBe(false)

    act(() => {
      result.current.setOverlayState("modal-b", { blurred: true, scrollLocked: false })
    })
    expect(document.body.matches(".blurred")).toBe(false)

    act(() => {
      result.current.setOverlayState("modal-c", { blurred: true, scrollLocked: true })
    })
    expect(document.body.matches(".blurred")).toBe(true)
    expect(document.body.style.overflow).toBe("hidden")
  })

  it("re-acquires the body scroll lock when an Activity-hidden shell becomes visible again", () => {
    document.body.style.overflow = "clip"

    const LockControl = () => {
      const { setOverlayState } = useAppShell()
      return (
        <button
          type="button"
          onClick={() => setOverlayState("dialog", { blurred: false, scrollLocked: true })}
        >
          Lock dialog
        </button>
      )
    }

    const renderActivity = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <AppShellProvider>
          <LockControl />
        </AppShellProvider>
      </Activity>
    )

    const view = render(renderActivity("visible"))

    fireEvent.click(screen.getByRole("button", { name: "Lock dialog" }))
    expect(document.body.style.overflow).toBe("hidden")

    view.rerender(renderActivity("hidden"))
    expect(document.body.style.overflow).toBe("clip")

    view.rerender(renderActivity("visible"))
    expect(document.body.style.overflow).toBe("hidden")
  })

  it("queries prefers-reduced-motion: reduce specifically when choosing default scroll behavior", () => {
    const { scrollToSpy } = trackElement(
      createScrollElement({
        dataScrollRoot: true,
        overflowY: "auto",
        scrollHeight: 1200,
        clientHeight: 400,
      })
    )

    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      createMediaQueryList(query, query === "(prefers-reduced-motion: reduce)")
    )

    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.scrollToTop()
    })

    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "auto" })
  })

  it("defaults to smooth scroll when window.matchMedia is absent", () => {
    const { scrollToSpy } = trackElement(
      createScrollElement({
        dataScrollRoot: true,
        overflowY: "auto",
        scrollHeight: 1200,
        clientHeight: 400,
      })
    )
    const originalDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia")
    Object.defineProperty(window, "matchMedia", {
      value: undefined,
      configurable: true,
      writable: true,
    })

    try {
      const { result } = renderHook(() => useAppShell(), { wrapper })

      act(() => {
        result.current.scrollToTop()
      })

      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "smooth" })
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, "matchMedia", originalDescriptor)
      } else {
        Reflect.deleteProperty(window, "matchMedia")
      }
    }
  })

  it("finds a scrollable #scroll-root container by id", () => {
    const { scrollToSpy } = trackElement(
      createScrollElement({
        id: "scroll-root",
        overflowY: "auto",
        scrollHeight: 1200,
        clientHeight: 400,
      })
    )

    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.scrollToTop("auto")
    })

    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "auto" })
  })

  it("accepts overflowY scroll containers and skips non-scrollable or equal-height candidates", () => {
    const hiddenCandidate = trackElement(
      createScrollElement({
        dataScrollRoot: true,
        overflowY: "hidden",
        scrollHeight: 1200,
        clientHeight: 400,
      })
    )
    const equalHeightCandidate = trackElement(
      createScrollElement({
        tag: "main",
        overflowY: "auto",
        scrollHeight: 400,
        clientHeight: 400,
      })
    )
    const scrollableById = trackElement(
      createScrollElement({
        id: "scroll-root",
        overflowY: "scroll",
        scrollHeight: 1200,
        clientHeight: 400,
      })
    )

    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.scrollToTop("auto")
    })

    expect(hiddenCandidate.scrollToSpy).not.toHaveBeenCalled()
    expect(equalHeightCandidate.scrollToSpy).not.toHaveBeenCalled()
    expect(scrollableById.scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "auto" })
  })

  it("eases scrollTop with cubic progress in the RAF fallback, stops at progress 1, and clears the frame id", () => {
    const { element } = trackElement(
      createScrollElement({
        dataScrollRoot: true,
        overflowY: "auto",
        scrollHeight: 2000,
        clientHeight: 500,
        scrollTop: 1000,
        scrollTo: () => {
          throw new Error("smooth scroll unsupported")
        },
      })
    )

    const frames: FrameRequestCallback[] = []
    let nextId = 10
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        frames.push(callback)
        nextId += 1
        return nextId
      })
    const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame")

    const { result, unmount } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.scrollToTop("smooth")
    })
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1)

    act(() => {
      frames.shift()?.(1000)
    })
    expect(element.scrollTop).toBe(1000)
    expect(requestAnimationFrame).toHaveBeenCalledTimes(2)

    act(() => {
      frames.shift()?.(1210)
    })
    expect(element.scrollTop).toBe(125)
    expect(requestAnimationFrame).toHaveBeenCalledTimes(3)

    act(() => {
      frames.shift()?.(1420)
    })
    expect(element.scrollTop).toBe(0)
    expect(requestAnimationFrame).toHaveBeenCalledTimes(3)

    unmount()
    expect(cancelAnimationFrame).not.toHaveBeenCalled()
  })

  it("cancels a pending RAF animation when scrollToTop is called again", () => {
    let shouldThrow = true
    trackElement(
      createScrollElement({
        dataScrollRoot: true,
        overflowY: "auto",
        scrollHeight: 2000,
        clientHeight: 500,
        scrollTop: 600,
        scrollTo: () => {
          if (shouldThrow) throw new Error("smooth scroll unsupported")
        },
      })
    )

    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(41)
    const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame")

    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.scrollToTop("smooth")
    })

    shouldThrow = false
    act(() => {
      result.current.scrollToTop("auto")
    })

    expect(cancelAnimationFrame).toHaveBeenCalledWith(41)
  })

  it("marks scroll snapshot at the exact 24px bottom threshold and skips 25px away", () => {
    const { element } = trackElement(
      createScrollElement({
        dataScrollRoot: true,
        overflowY: "auto",
        scrollHeight: 1000,
        clientHeight: 500,
        scrollTop: 475,
      })
    )

    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.markScrollSnapshot()
    })
    expect(window.sessionStorage.getItem("__scrollTopNext")).toBeNull()

    element.scrollTop = 476
    act(() => {
      result.current.markScrollSnapshot()
    })
    expect(window.sessionStorage.getItem("__scrollTopNext")).toBe("1")
  })

  it("does not schedule restoration frames when sessionStorage.getItem throws", () => {
    trackElement(
      createScrollElement({
        dataScrollRoot: true,
        overflowY: "auto",
        scrollHeight: 2000,
        clientHeight: 500,
      })
    )

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable")
    })
    const requestAnimationFrame = vi.spyOn(window, "requestAnimationFrame")

    const { result } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.restoreScrollIfNeeded()
    })

    expect(requestAnimationFrame).not.toHaveBeenCalled()
  })

  it("cancels any prior pending RAF when restoreScrollIfNeeded runs and tracks the fallback frame until unmount", () => {
    trackElement(
      createScrollElement({
        dataScrollRoot: true,
        overflowY: "auto",
        scrollHeight: 2000,
        clientHeight: 500,
        scrollTop: 500,
        scrollTo: () => {
          throw new Error("smooth scroll unsupported")
        },
      })
    )

    const frames: FrameRequestCallback[] = []
    let nextId = 50
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback)
      nextId += 1
      return nextId
    })
    const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame")
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      createMediaQueryList(query, false)
    )

    const { result, unmount } = renderHook(() => useAppShell(), { wrapper })

    act(() => {
      result.current.scrollToTop("smooth")
    })
    frames.shift()

    window.sessionStorage.setItem("__scrollTopNext", "1")
    act(() => {
      result.current.restoreScrollIfNeeded()
    })
    expect(cancelAnimationFrame).toHaveBeenCalledWith(51)

    act(() => {
      frames.shift()?.(0)
    })
    act(() => {
      frames.shift()?.(0)
    })

    cancelAnimationFrame.mockClear()
    unmount()
    expect(cancelAnimationFrame).toHaveBeenCalledWith(54)
  })
})
