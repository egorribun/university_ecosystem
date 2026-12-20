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

  it("scrolls to top via fallback animation when native scrollTo throws and stops cleanly on completion or unmount", () => {
    vi.useFakeTimers()
    try {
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

      const { result, unmount } = renderHook(() => useAppShell(), { wrapper })

      act(() => {
        result.current.scrollToTop("smooth")
      })
      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(element.scrollTop).toBe(0)

      // Start a second fallback scroll and unmount mid-flight: scrollTop must stop changing.
      element.scrollTop = 800
      act(() => {
        result.current.scrollToTop("smooth")
      })
      unmount()
      const scrollAfterUnmount = element.scrollTop
      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(element.scrollTop).toBe(scrollAfterUnmount)
    } finally {
      vi.useRealTimers()
    }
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

  it("leaves scroll position unchanged when sessionStorage is unavailable during restoreScrollIfNeeded", () => {
    vi.useFakeTimers()
    const originalStorage = Object.getOwnPropertyDescriptor(window, "sessionStorage")
    try {
      const { element } = trackElement(
        createScrollElement({
          dataScrollRoot: true,
          overflowY: "auto",
          scrollHeight: 2000,
          clientHeight: 500,
          scrollTop: 450,
        })
      )

      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        get: () => {
          throw new Error("storage unavailable")
        },
      })

      const { result } = renderHook(() => useAppShell(), { wrapper })

      expect(() => {
        act(() => {
          result.current.restoreScrollIfNeeded()
        })
      }).not.toThrow()

      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(element.scrollTop).toBe(450)
    } finally {
      if (originalStorage) {
        Object.defineProperty(window, "sessionStorage", originalStorage)
      }
      vi.useRealTimers()
    }
  })
})
