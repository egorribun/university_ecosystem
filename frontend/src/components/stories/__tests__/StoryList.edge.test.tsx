import { createEvent, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"
import { StoryList } from "@/components/stories/StoryList"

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
  it("keeps loading skeletons, empty status, and story list mutually exclusive", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const { container, rerender } = render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={[]} loading onOpenStory={vi.fn()} />
      </I18nextProvider>
    )

    expect(container.querySelectorAll('[aria-busy="true"][aria-hidden="true"]')).toHaveLength(8)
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

  it("marks story items as non-draggable, shows short_text tooltips, and renders fallback monogram initials", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} onOpenStory={vi.fn()} activeStoryId="c1" />
      </I18nextProvider>
    )

    const items = screen.getAllByRole("listitem")
    expect(items).toHaveLength(2)
    for (const item of items) {
      expect(item).toHaveAttribute("draggable", "false")
    }

    expect(screen.getByRole("button", { name: "Story: Cover Story" })).toHaveAttribute(
      "title",
      "Cover short text"
    )
    expect(screen.getByRole("button", { name: "Story: Second Cover" })).toHaveAttribute(
      "title",
      "Second Cover"
    )
    expect(screen.getByText("Se")).toBeInTheDocument()
  })

  it("handles wheel scrolling after transitioning from loading and ignores wheel events after unmount", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })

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

    setLayout(ul, 50, 1000, 300)
    const wheelWhileMounted = createEvent.wheel(ul, { deltaY: 100, deltaX: 0 })
    fireEvent(ul, wheelWhileMounted)
    expect(wheelWhileMounted.defaultPrevented).toBe(true)
    expect(ul.scrollLeft).toBe(150)

    unmount()

    const wheelAfterUnmount = createEvent.wheel(ul, { deltaY: 100, deltaX: 0 })
    fireEvent(ul, wheelAfterUnmount)
    expect(wheelAfterUnmount.defaultPrevented).toBe(false)
    expect(ul.scrollLeft).toBe(150)
  })

  it("opens a story on an initial touch tap without a preceding mouse press", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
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

  it("enforces the strict 5px drag threshold, stops on release/cancel/leave, and resets click suppression", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const onOpenStory = vi.fn()
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={sampleStories} onOpenStory={onOpenStory} />
      </I18nextProvider>
    )

    const ul = screen.getByRole("list", { name: "Stories" })
    const firstStory = screen.getByRole("button", { name: "Story: Cover Story" })
    setLayout(ul, 50, 1000, 300)

    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 9 })

    // Movement equal to DRAG_THRESHOLD (5px) must not initiate a drag.
    const atThreshold = createEvent.pointerMove(ul, {
      pointerType: "mouse",
      clientX: 105,
      pointerId: 9,
    })
    fireEvent(ul, atThreshold)
    expect(atThreshold.defaultPrevented).toBe(false)
    expect(ul.scrollLeft).toBe(50)

    // Movement beyond DRAG_THRESHOLD (6px) scrolls.
    const pastThreshold = createEvent.pointerMove(ul, {
      pointerType: "mouse",
      clientX: 94,
      pointerId: 9,
    })
    fireEvent(ul, pastThreshold)
    expect(pastThreshold.defaultPrevented).toBe(true)
    expect(ul.scrollLeft).toBe(56)

    // Subsequent moves continue scrolling.
    const secondDragMove = createEvent.pointerMove(ul, {
      pointerType: "mouse",
      clientX: 80,
      pointerId: 9,
    })
    fireEvent(ul, secondDragMove)
    expect(secondDragMove.defaultPrevented).toBe(true)
    expect(ul.scrollLeft).toBe(70)

    // Releasing the pointer stops drag tracking for subsequent pointer moves.
    fireEvent.pointerUp(ul, { pointerType: "mouse", pointerId: 9 })

    const afterReleaseMove = createEvent.pointerMove(ul, {
      pointerType: "mouse",
      clientX: 20,
      pointerId: 9,
    })
    fireEvent(ul, afterReleaseMove)
    expect(afterReleaseMove.defaultPrevented).toBe(false)
    expect(ul.scrollLeft).toBe(70)

    // The trailing pointer click is suppressed once, and the next pointer click succeeds.
    fireEvent.click(firstStory, { detail: 1 })
    expect(onOpenStory).not.toHaveBeenCalled()

    fireEvent.click(firstStory, { detail: 1 })
    expect(onOpenStory).toHaveBeenCalledExactlyOnceWith(sampleStories[0], 0)

    // pointerCancel and pointerLeave must also terminate an active drag.
    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 10 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 80, pointerId: 10 })
    expect(ul.scrollLeft).toBe(90)
    fireEvent.pointerCancel(ul, { pointerType: "mouse", pointerId: 10 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 40, pointerId: 10 })
    expect(ul.scrollLeft).toBe(90)

    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 11 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 80, pointerId: 11 })
    expect(ul.scrollLeft).toBe(110)
    fireEvent.pointerLeave(ul, { pointerType: "mouse", pointerId: 11 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 40, pointerId: 11 })
    expect(ul.scrollLeft).toBe(110)
  })

  it("completes pointer release cleanly when hasPointerCapture is unavailable", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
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
  })
})
