import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"
import { StoryList } from "@/components/stories/StoryList"

function createLazyI18n() {
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      if (language === "en" && namespace === "dashboard") {
        callback(null, enDashboard as Record<string, unknown>)
      } else {
        callback(new Error(`Missing namespace ${language}/${namespace}`), false)
      }
    },
  }
  const instance = i18next.createInstance()
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: false,
      ns: [],
      defaultNS: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

const sampleStories: DashboardStory[] = [
  {
    id: "c1",
    title: "Cover Story",
    created_at: "2026-01-15T10:00:00.000Z",
    expires_at: "2026-01-16T10:00:00.000Z",
    published_at: "2026-01-15T10:00:00.000Z",
    is_active: true,
    cover_url: "https://example.test/story-cover.jpg",
    cover_url_optimized: null,
    short_text: "Cover short text",
  },
  {
    id: "c2",
    title: "Second Cover",
    created_at: "2026-01-15T10:00:00.000Z",
    expires_at: "2026-01-16T10:00:00.000Z",
    published_at: "2026-01-15T10:00:00.000Z",
    is_active: true,
    cover_url: null,
    cover_url_optimized: null,
    short_text: "",
  },
]

function setLayout(el: HTMLElement, scrollLeft: number, scrollWidth: number, clientWidth: number) {
  Object.defineProperty(el, "scrollLeft", { configurable: true, writable: true, value: scrollLeft })
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth })
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("StoryList edge behaviors", () => {
  it("keeps loading skeletons, empty status, and story list mutually exclusive with exact sizing", () => {
    const i18n = createLazyI18n()
    const { container, rerender } = render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={[]} loading onOpenStory={vi.fn()} />
      </I18nextProvider>
    )

    const skeletonItems = Array.from(
      container.querySelectorAll<HTMLElement>('[aria-busy="true"][aria-hidden="true"]')
    ).map((el) => el.parentElement)
    expect(skeletonItems).toHaveLength(8)
    for (const wrapper of skeletonItems) {
      expect(wrapper).not.toBeNull()
      expect(wrapper!.style.width).toBe("var(--size-story-md)")
      expect(wrapper!.style.minHeight).toBe("var(--size-story-md)")
      expect(wrapper!.style.minWidth).toBe("var(--size-story-md)")
      expect(wrapper!.style.flexBasis).toBe("var(--size-story-md)")
    }
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()

    // While reloading existing stories, neither the empty state nor the story list is rendered.
    rerender(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} loading onOpenStory={vi.fn()} />
      </I18nextProvider>
    )
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()

    // Empty and idle renders only the localized status block.
    rerender(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={[]} loading={false} onOpenStory={vi.fn()} />
      </I18nextProvider>
    )
    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("No stories to show yet")
    expect(status).toHaveTextContent("New stories will appear here once they are published.")
    expect(screen.queryByRole("list")).not.toBeInTheDocument()

    // Populated and idle renders only the story list.
    rerender(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} loading={false} onOpenStory={vi.fn()} />
      </I18nextProvider>
    )
    expect(screen.getByRole("list", { name: "Stories" })).toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("renders non-draggable story items with consistent diameter, active-only outline, and monogram sizing", () => {
    const i18n = createLazyI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} onOpenStory={vi.fn()} activeStoryId="c1" />
      </I18nextProvider>
    )

    const items = screen.getAllByRole("listitem")
    expect(items).toHaveLength(2)
    for (const item of items) {
      expect(item).toHaveAttribute("draggable", "false")
      expect(item.style.width).toBe("var(--size-story-md)")
      expect(item.style.minHeight).toBe("var(--size-story-md)")
      expect(item.style.minWidth).toBe("var(--size-story-md)")
      expect(item.style.flexBasis).toBe("var(--size-story-md)")
    }

    const activeButton = screen.getByRole("button", { name: "Story: Cover Story" })
    const inactiveButton = screen.getByRole("button", { name: "Story: Second Cover" })

    expect(activeButton.style.outline.toLowerCase()).toBe("2px solid currentcolor")
    expect(activeButton.style.outlineOffset).toBe("3px")
    expect(inactiveButton.style.outline).toBe("")
    expect(inactiveButton.style.outlineOffset).toBe("")

    const initials = screen.getByText("Se")
    expect(initials.style.fontSize).toBe("var(--fs-fluid-h3)")
  })

  it("computes initial fade mask on mount and enforces exact edge gradients including the 1px overflow threshold", () => {
    const i18n = createLazyI18n()
    const scrollWidthSpy = vi
      .spyOn(Element.prototype, "scrollWidth", "get")
      .mockImplementation(function (this: Element) {
        return this.tagName === "UL" ? 1000 : 0
      })
    const clientWidthSpy = vi
      .spyOn(Element.prototype, "clientWidth", "get")
      .mockImplementation(function (this: Element) {
        return this.tagName === "UL" ? 300 : 0
      })

    try {
      render(
        <I18nextProvider i18n={i18n}>
          <StoryList stories={sampleStories} onOpenStory={vi.fn()} />
        </I18nextProvider>
      )

      const ul = screen.getByRole("list", { name: "Stories" })
      // Without any scroll or resize event, mount effect evaluates the start edge fade.
      expect(ul.style.maskImage).toBe("linear-gradient(to right, black 85%, transparent 100%)")

      // Middle position shows dual-edge fade.
      setLayout(ul, 300, 1000, 300)
      fireEvent.scroll(ul)
      expect(ul.style.maskImage).toBe(
        "linear-gradient(to right, transparent 0%, black 10%, black 90%, transparent 100%)"
      )

      // End position fades only the leading edge.
      setLayout(ul, 700, 1000, 300)
      fireEvent.scroll(ul)
      expect(ul.style.maskImage).toBe("linear-gradient(to left, black 85%, transparent 100%)")

      // Boundary: maxScroll === 1 clears fade even if scrollLeft briefly exceeds maxScroll during resize.
      setLayout(ul, 2, 301, 300)
      fireEvent.scroll(ul)
      expect(ul.style.maskImage).toBe("")

      // Boundary: maxScroll === 2 enables the start fade when positioned at 0.
      setLayout(ul, 0, 302, 300)
      fireEvent.scroll(ul)
      expect(ul.style.maskImage).toBe("linear-gradient(to right, black 85%, transparent 100%)")
    } finally {
      scrollWidthSpy.mockRestore()
      clientWidthSpy.mockRestore()
    }
  })

  it("registers wheel as non-passive and scroll as passive, reattaches after loading, and cleans up on unmount", () => {
    const i18n = createLazyI18n()
    const addSpy = vi.spyOn(HTMLElement.prototype, "addEventListener")
    const removeSpy = vi.spyOn(HTMLElement.prototype, "removeEventListener")

    const { rerender, unmount } = render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={[]} loading onOpenStory={vi.fn()} />
      </I18nextProvider>
    )

    rerender(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} loading={false} onOpenStory={vi.fn()} />
      </I18nextProvider>
    )

    const ul = screen.getByRole("list", { name: "Stories" })

    const wheelRegistration = addSpy.mock.calls.find(
      (call, index) => addSpy.mock.instances[index] === ul && call[0] === "wheel"
    )
    const scrollRegistration = addSpy.mock.calls.find(
      (call, index) => addSpy.mock.instances[index] === ul && call[0] === "scroll"
    )
    expect(wheelRegistration?.[2]).toEqual({ passive: false })
    expect(scrollRegistration?.[2]).toEqual({ passive: true })

    // Listeners re-attached after transitioning from loading to populated.
    setLayout(ul, 50, 1000, 300)
    const wheelWhileMounted = createEvent.wheel(ul, { deltaY: 100, deltaX: 0 })
    fireEvent(ul, wheelWhileMounted)
    expect(wheelWhileMounted.defaultPrevented).toBe(true)
    expect(ul.scrollLeft).toBe(150)

    fireEvent.scroll(ul)
    expect(ul.style.maskImage).toBe(
      "linear-gradient(to right, transparent 0%, black 10%, black 90%, transparent 100%)"
    )

    unmount()

    const scrollRemoval = removeSpy.mock.calls.find(
      (call, index) =>
        removeSpy.mock.instances[index] === ul &&
        call[0] === "scroll" &&
        call[1] === scrollRegistration?.[1]
    )
    expect(scrollRemoval).toBeDefined()

    const wheelAfterUnmount = createEvent.wheel(ul, { deltaY: 100, deltaX: 0 })
    fireEvent(ul, wheelAfterUnmount)
    expect(wheelAfterUnmount.defaultPrevented).toBe(false)
    expect(ul.scrollLeft).toBe(150)
  })

  it("opens a story on an initial touch tap without a preceding mouse press", () => {
    const i18n = createLazyI18n()
    const onOpenStory = vi.fn()
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} onOpenStory={onOpenStory} />
      </I18nextProvider>
    )

    const ul = screen.getByRole("list", { name: "Stories" })
    const firstStory = screen.getByRole("button", { name: "Story: Cover Story" })

    fireEvent.pointerDown(ul, { pointerType: "touch", button: 0, clientX: 100 })
    fireEvent.pointerUp(ul, { pointerType: "touch", clientX: 100 })
    fireEvent.click(firstStory, { detail: 1 })

    expect(onOpenStory).toHaveBeenCalledExactlyOnceWith(sampleStories[0], 0)
  })

  it("enforces the strict 5px drag threshold, captures pointer once, stops on release, and resets click suppression", () => {
    const i18n = createLazyI18n()
    const onOpenStory = vi.fn()
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} onOpenStory={onOpenStory} />
      </I18nextProvider>
    )

    const ul = screen.getByRole("list", { name: "Stories" })
    const firstStory = screen.getByRole("button", { name: "Story: Cover Story" })
    setLayout(ul, 50, 1000, 300)
    const setPointerCaptureSpy = vi.spyOn(ul, "setPointerCapture")

    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 9 })

    // Movement equal to DRAG_THRESHOLD (5px) must not initiate a drag.
    const atThreshold = createEvent.pointerMove(ul, {
      pointerType: "mouse",
      clientX: 105,
      pointerId: 9,
    })
    fireEvent(ul, atThreshold)
    expect(atThreshold.defaultPrevented).toBe(false)
    expect(ul.style.scrollSnapType).toBe("")
    expect(ul.scrollLeft).toBe(50)
    expect(setPointerCaptureSpy).not.toHaveBeenCalled()

    // Movement beyond DRAG_THRESHOLD (6px) captures once and scrolls.
    const pastThreshold = createEvent.pointerMove(ul, {
      pointerType: "mouse",
      clientX: 94,
      pointerId: 9,
    })
    fireEvent(ul, pastThreshold)
    expect(pastThreshold.defaultPrevented).toBe(true)
    expect(ul.style.scrollSnapType).toBe("none")
    expect(ul.scrollLeft).toBe(56)
    expect(setPointerCaptureSpy).toHaveBeenCalledExactlyOnceWith(9)

    // Subsequent moves continue scrolling without re-capturing the pointer.
    const secondDragMove = createEvent.pointerMove(ul, {
      pointerType: "mouse",
      clientX: 80,
      pointerId: 9,
    })
    fireEvent(ul, secondDragMove)
    expect(secondDragMove.defaultPrevented).toBe(true)
    expect(ul.scrollLeft).toBe(70)
    expect(setPointerCaptureSpy).toHaveBeenCalledOnce()

    // Releasing the pointer stops drag tracking for subsequent pointer moves.
    fireEvent.pointerUp(ul, { pointerType: "mouse", pointerId: 9 })
    expect(ul.style.scrollSnapType).toBe("")

    const afterReleaseMove = createEvent.pointerMove(ul, {
      pointerType: "mouse",
      clientX: 20,
      pointerId: 9,
    })
    fireEvent(ul, afterReleaseMove)
    expect(afterReleaseMove.defaultPrevented).toBe(false)
    expect(ul.scrollLeft).toBe(70)
    expect(ul.style.scrollSnapType).toBe("")

    // The trailing pointer click is suppressed once, and the next pointer click succeeds.
    fireEvent.click(firstStory, { detail: 1 })
    expect(onOpenStory).not.toHaveBeenCalled()

    fireEvent.click(firstStory, { detail: 1 })
    expect(onOpenStory).toHaveBeenCalledExactlyOnceWith(sampleStories[0], 0)
  })

  it("completes pointer release cleanly when hasPointerCapture is unavailable", () => {
    const i18n = createLazyI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} onOpenStory={vi.fn()} />
      </I18nextProvider>
    )

    const ul = screen.getByRole("list", { name: "Stories" })
    Object.defineProperty(ul, "hasPointerCapture", { configurable: true, value: undefined })

    const errors = collectWindowErrors(() => {
      fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 3 })
      fireEvent.pointerUp(ul, { pointerType: "mouse", pointerId: 3 })
    })

    expect(errors).toEqual([])
    expect(ul.style.scrollSnapType).toBe("")
  })

  it("updates fade mask gradients in a single style write without clearing the mask between edges", () => {
    const i18n = createLazyI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} onOpenStory={vi.fn()} />
      </I18nextProvider>
    )

    const ul = screen.getByRole("list", { name: "Stories" })
    setLayout(ul, 700, 1000, 300)
    fireEvent.scroll(ul)

    const observer = new MutationObserver(() => {})
    observer.observe(ul, {
      attributes: true,
      attributeFilter: ["style"],
      attributeOldValue: true,
    })

    try {
      // End -> start edge
      setLayout(ul, 0, 1000, 300)
      fireEvent.scroll(ul)
      const toStart = observer.takeRecords()
      expect(toStart).toHaveLength(1)
      expect(ul.style.maskImage).toBe("linear-gradient(to right, black 85%, transparent 100%)")

      // Start -> end edge
      setLayout(ul, 700, 1000, 300)
      fireEvent.scroll(ul)
      const toEnd = observer.takeRecords()
      expect(toEnd).toHaveLength(1)
      expect(ul.style.maskImage).toBe("linear-gradient(to left, black 85%, transparent 100%)")

      // End -> middle (dual-edge fade)
      setLayout(ul, 300, 1000, 300)
      fireEvent.scroll(ul)
      const toMiddle = observer.takeRecords()
      expect(toMiddle).toHaveLength(1)
      expect(ul.style.maskImage).toBe(
        "linear-gradient(to right, transparent 0%, black 10%, black 90%, transparent 100%)"
      )
    } finally {
      observer.disconnect()
    }
  })
})
