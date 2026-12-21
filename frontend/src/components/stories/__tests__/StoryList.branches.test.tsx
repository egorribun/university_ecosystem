import { useLayoutEffect, useRef, type ReactNode } from "react"
import { act, createEvent, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { StoryList } from "../StoryList"
import type { StoryItem } from "@/types/Story"

// Mirror the existing StoryList.test.tsx i18n scaffold + expose the list aria-label key.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: any) => {
      if (key === "aria.storyItem") return `Story: ${options?.title}`
      if (key === "aria.storiesList") return "Stories list"
      if (key === "stories.heading") return "Stories"
      return key
    },
  }),
}))

// A story WITH cover_url to drive the truthy <SmartImage> branch (lines 270-279)
// + the index===0 LCP eager/fetchpriority branch. cover_url is jsdom-safe — <img>
// never fetches in jsdom (no network), it just renders.
const storiesWithCover: StoryItem[] = [
  {
    id: "c1",
    title: "Cover Story",
    created_at: "2026-01-15T10:00:00.000Z",
    expires_at: "2026-01-16T10:00:00.000Z",
    published_at: "2026-01-15T10:00:00.000Z",
    is_active: true,
    cover_url: "https://picsum.photos/seed/story-cover/200/200",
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
    cover_url: null, // initials-span fallback branch (lines 281-287)
    cover_url_optimized: null,
    short_text: "", // empty short_text → tooltip falls back to title (line 234)
  },
]

/** Mutate jsdom layout props that default to 0 so updateScrollEdge can reach real branches. */
function setLayout(el: HTMLElement, scrollLeft: number, scrollWidth: number, clientWidth: number) {
  Object.defineProperty(el, "scrollLeft", { configurable: true, writable: true, value: scrollLeft })
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth })
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth })
}

function getList(): HTMLUListElement {
  return screen.getByRole("list") as HTMLUListElement
}

/**
 * Lays the strip out before the list's own effects run: a parent's layout effect
 * fires after the strip is attached and before any passive effect of the commit.
 */
function LaidOutStrip({
  scrollLeft,
  scrollWidth,
  clientWidth,
  children,
}: {
  scrollLeft: number
  scrollWidth: number
  clientWidth: number
  children: ReactNode
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const strip = hostRef.current?.querySelector("ul")
    if (strip) setLayout(strip, scrollLeft, scrollWidth, clientWidth)
  }, [scrollLeft, scrollWidth, clientWidth])
  return <div ref={hostRef}>{children}</div>
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe("StoryList branches", () => {
  it("renders the active-story outline and cover image with LCP priority for index 0", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} activeStoryId="c1" />)

    // Active story uses a crisp outline instead of a glow.
    const activeBtn = screen.getByLabelText("Story: Cover Story")
    expect(activeBtn).toHaveAttribute("data-active", "true")
    expect((activeBtn as HTMLElement).style.outline).not.toBe("")
    expect((activeBtn as HTMLElement).style.boxShadow).toBe("")

    // First story (index 0, cover_url set) → eager/fetchpriority LCP image (276-278)
    const firstImg = screen.getByAltText("Cover Story") as HTMLImageElement
    expect(firstImg).toHaveAttribute("loading", "eager")
    expect(firstImg).toHaveAttribute("fetchpriority", "high")

    // Inactive story button has no data-active attribute + no boxShadow (else branch line 267)
    const inactiveBtn = screen.getByLabelText("Story: Second Cover")
    expect(inactiveBtn).not.toHaveAttribute("data-active")
    expect((inactiveBtn as HTMLElement).style.boxShadow).toBe("")
  })

  it("offsets the active-story outline from the circle and leaves the others unframed", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} activeStoryId="c1" />)

    const activeBtn = screen.getByLabelText("Story: Cover Story")
    expect(activeBtn.style.outline).toContain("2px solid")
    expect(activeBtn.style.outlineOffset).toBe("3px")

    const inactiveBtn = screen.getByLabelText("Story: Second Cover")
    expect(inactiveBtn.style.outline).toBe("")
    expect(inactiveBtn.style.outlineOffset).toBe("")
  })

  it("renders the initials-span fallback when cover_url is null", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    // Second story has no cover_url → initials span renders first 2 chars (line 285)
    expect(screen.getByText("Se")).toBeInTheDocument()
    expect(screen.getByLabelText("Story: Second Cover")).toHaveAttribute("title", "Second Cover")
  })

  it("safely ignores a queued resize callback after unmount", () => {
    let resizeCallback: ResizeObserverCallback | undefined
    const disconnect = vi.fn()

    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnect()
      }
    }

    vi.stubGlobal("ResizeObserver", ResizeObserverStub)
    const { unmount } = render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    expect(resizeCallback).toBeDefined()

    unmount()

    expect(disconnect).toHaveBeenCalledOnce()
    expect(() => resizeCallback?.([], {} as ResizeObserver)).not.toThrow()
  })

  it("uses the LCP priority only for the first covered story", () => {
    const secondCoveredStory = { ...storiesWithCover[1]!, cover_url: "https://example.test/second" }
    render(<StoryList stories={[storiesWithCover[0]!, secondCoveredStory]} onOpenStory={vi.fn()} />)

    const secondImg = screen.getByAltText("Second Cover")
    expect(secondImg).not.toHaveAttribute("loading", "eager")
    expect(secondImg).not.toHaveAttribute("fetchpriority", "high")
  })

  it("sets the start-edge fade mask when scrolled to start (lines 61, 165-169)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    setLayout(ul, 0, 1000, 300) // maxScroll 700, scrollLeft 0 → atStart
    fireEvent.scroll(ul)
    expect(ul.style.maskImage).toContain("to right")
    expect(ul.style.maskImage).toContain("transparent 100%")
  })

  it("fades a different side of the strip at the start, in the middle and at the end", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    const maskAt = (scrollLeft: number) => {
      setLayout(ul, scrollLeft, 1000, 300) // maxScroll 700
      fireEvent.scroll(ul)
      return ul.style.maskImage
    }

    const masks = [maskAt(0), maskAt(300), maskAt(700)]

    expect(masks).not.toContain("")
    expect(new Set(masks).size).toBe(3)
  })

  it("sets the middle-edge fade mask when scrolled into the middle (lines 66, 175-181)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    setLayout(ul, 300, 1000, 300) // maxScroll 700, scrollLeft 300 → middle
    fireEvent.scroll(ul)
    expect(ul.style.maskImage).toContain("black 10%")
    expect(ul.style.maskImage).toContain("black 90%")
  })

  it("sets the end-edge fade mask when scrolled to the end (lines 65, 171-174)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    setLayout(ul, 700, 1000, 300) // scrollLeft >= maxScroll-1 → atEnd
    fireEvent.scroll(ul)
    expect(ul.style.maskImage).toContain("to left")
  })

  it("keeps 'none' edge when content fits (maxScroll <= 1, lines 57-58)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    setLayout(ul, 0, 300, 300) // maxScroll 0
    fireEvent.scroll(ul)
    expect(ul.style.maskImage).toBe("")
  })

  it("converts vertical wheel input to clamped horizontal scrolling", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    setLayout(ul, 50, 1000, 300)

    const forward = createEvent.wheel(ul, { deltaY: 100, deltaX: 0 })
    fireEvent(ul, forward)
    expect(forward.defaultPrevented).toBe(true)
    expect(ul.scrollLeft).toBe(150)

    const upperClamp = createEvent.wheel(ul, { deltaY: 1000, deltaX: 0 })
    fireEvent(ul, upperClamp)
    expect(ul.scrollLeft).toBe(700)

    const lowerClamp = createEvent.wheel(ul, { deltaY: -1000, deltaX: 0 })
    fireEvent(ul, lowerClamp)
    expect(ul.scrollLeft).toBe(0)
  })

  it("ignores horizontal, zero-delta, and non-scrollable wheel input", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    setLayout(ul, 50, 1000, 300)

    const horizontal = createEvent.wheel(ul, { deltaY: 50, deltaX: 2 })
    fireEvent(ul, horizontal)
    expect(horizontal.defaultPrevented).toBe(false)

    const zero = createEvent.wheel(ul, { deltaY: 0, deltaX: 0 })
    fireEvent(ul, zero)
    expect(zero.defaultPrevented).toBe(false)

    setLayout(ul, 0, 300, 300)
    const fitting = createEvent.wheel(ul, { deltaY: 50, deltaX: 0 })
    fireEvent(ul, fitting)
    expect(fitting.defaultPrevented).toBe(false)
  })

  it("prevents native drag initiation on the horizontal story list", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    const dragStart = createEvent.dragStart(ul)
    fireEvent(ul, dragStart)
    expect(dragStart.defaultPrevented).toBe(true)
  })

  it("sets 'none' edge when both atStart and atEnd are true (line 63)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    // maxScroll = 2 (>1 passes guard); scrollLeft 1 → atStart (1<=1) AND atEnd (1>=1) → both → "none"
    setLayout(ul, 1, 302, 300)
    fireEvent.scroll(ul)
    expect(ul.style.maskImage).toBe("")
  })

  it("performs a mouse drag-to-scroll past the threshold (lines 122-136)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    Object.defineProperty(ul, "scrollLeft", { configurable: true, writable: true, value: 50 })

    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100 })
    // dx = 40 - 100 = -60, |dx| > 5 → real drag → snap disabled + scrollLeft updated
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 40, pointerId: 1 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 30, pointerId: 1 })

    expect(ul.style.scrollSnapType).toBe("none")
    expect(ul).toHaveClass("cursor-grabbing")
    // The second move keeps the active drag and updates against the original press position.
    expect((ul as HTMLElement).scrollLeft).toBe(120)

    fireEvent.pointerUp(ul, { pointerType: "mouse", pointerId: 1 })
    // snap re-enabled (cleared) + drag flag off
    expect(ul.style.scrollSnapType).toBe("")
    expect(ul).toHaveClass("cursor-grab")
  })

  it("releases pointer capture after a captured drag", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    const hasPointerCapture = vi.spyOn(ul, "hasPointerCapture").mockReturnValue(true)
    const releasePointerCapture = vi.spyOn(ul, "releasePointerCapture")

    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 40, pointerId: 7 })
    fireEvent.pointerUp(ul, { pointerType: "mouse", pointerId: 7 })

    expect(hasPointerCapture).toHaveBeenCalledWith(7)
    expect(releasePointerCapture).toHaveBeenCalledWith(7)
  })

  it("ignores a press that never exceeds the drag threshold (line 125 false branch)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100 })
    // dx = 3 → below DRAG_THRESHOLD (5) → no snap change, stays grab cursor
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 103, pointerId: 1 })
    expect(ul.style.scrollSnapType).toBe("")
    expect(ul).toHaveClass("cursor-grab")
  })

  it("ignores non-mouse pointerdown (line 109 early return — touch)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    fireEvent.pointerDown(ul, { pointerType: "touch", button: 0, clientX: 100 })
    // isPressedRef never set → move is a no-op (line 121 early return)
    fireEvent.pointerMove(ul, { pointerType: "touch", clientX: 40, pointerId: 1 })
    expect(ul.style.scrollSnapType).toBe("")
  })

  it("ignores a non-primary (right) mouse button on pointerdown (line 109 button branch)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 2, clientX: 100 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 40, pointerId: 1 })
    expect(ul.style.scrollSnapType).toBe("")
  })

  it("ignores a pointermove with no active press (line 121 early return)", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    // pointerMove without a preceding pointerDown → isPressedRef false → early return
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 40, pointerId: 1 })
    expect(ul.style.scrollSnapType).toBe("")
  })

  it("swallows the click that immediately follows a drag (lines 152-155)", () => {
    const handleOpen = vi.fn()
    render(<StoryList stories={storiesWithCover} onOpenStory={handleOpen} />)
    const ul = getList()
    Object.defineProperty(ul, "scrollLeft", { configurable: true, writable: true, value: 0 })
    const storyBtn = screen.getByLabelText("Story: Cover Story")

    // Drag past threshold → hasDragged.current = true. The trailing native `click`
    // (NOT a fresh pointerdown) is what production swallows — fireEvent.click avoids
    // re-running handlePointerDown the way a full userEvent pointer sequence would.
    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 30, pointerId: 1 })
    fireEvent.pointerUp(ul, { pointerType: "mouse", pointerId: 1 })

    fireEvent.click(storyBtn, { detail: 1 })
    expect(handleOpen).not.toHaveBeenCalled()

    // hasDragged was reset to false → a FOLLOWING click opens the story normally
    fireEvent.click(storyBtn)
    expect(handleOpen).toHaveBeenCalledWith(storiesWithCover[0]!, 0)
  })

  it("opens a story with Enter after a drag that did not click a story", async () => {
    const user = userEvent.setup()
    const handleOpen = vi.fn()
    render(<StoryList stories={storiesWithCover} onOpenStory={handleOpen} />)
    const ul = getList()
    const storyButton = screen.getByRole("button", { name: "Story: Cover Story" })

    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 30, pointerId: 1 })
    fireEvent.pointerUp(ul, { pointerType: "mouse", pointerId: 1 })
    expect(handleOpen).not.toHaveBeenCalled()

    storyButton.focus()
    await user.keyboard("{Enter}")
    expect(handleOpen).toHaveBeenCalledExactlyOnceWith(storiesWithCover[0]!, 0)
  })

  it("fires onPrefetch from focus-capture on the wrapper (lines around 190-191)", () => {
    const handlePrefetch = vi.fn()
    const { container } = render(
      <StoryList stories={storiesWithCover} onOpenStory={vi.fn()} onPrefetch={handlePrefetch} />
    )
    const wrapper = container.querySelector("[data-fade]") as HTMLElement
    fireEvent.focus(wrapper)
    expect(handlePrefetch).toHaveBeenCalled()
  })

  it("renders empty status when not loading and there are no stories (line 161)", () => {
    render(<StoryList stories={[]} loading={false} onOpenStory={vi.fn()} />)
    expect(screen.getByRole("status")).toBeInTheDocument()
  })

  it("attaches the resize observer when stories appear after loading", () => {
    let resizeCallback: ResizeObserverCallback | undefined
    const observe = vi.fn()

    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
      observe = observe
      unobserve() {}
      disconnect() {}
    }

    vi.stubGlobal("ResizeObserver", ResizeObserverStub)
    const onOpenStory = vi.fn()
    const { rerender } = render(<StoryList stories={[]} loading onOpenStory={onOpenStory} />)
    expect(observe).not.toHaveBeenCalled()

    rerender(<StoryList stories={storiesWithCover} loading={false} onOpenStory={onOpenStory} />)

    const ul = getList()
    expect(observe).toHaveBeenCalledWith(ul)
    setLayout(ul, 0, 1000, 300)
    act(() => resizeCallback?.([], {} as ResizeObserver))

    expect(ul.style.maskImage).toContain("to right")
  })

  it("shows the edge fade on the first render, before any scroll or resize", () => {
    render(
      <LaidOutStrip scrollLeft={0} scrollWidth={1000} clientWidth={300}>
        <StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />
      </LaidOutStrip>
    )
    const ul = getList()
    const firstMask = ul.style.maskImage

    fireEvent.scroll(ul)

    expect(firstMask).not.toBe("")
    expect(ul.style.maskImage).toBe(firstMask)
  })

  it("shows no fade for content that fits, even with a stale scroll position", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()

    setLayout(ul, 200, 300, 300) // nothing to scroll
    fireEvent.scroll(ul)
    expect(ul.style.maskImage).toBe("")

    setLayout(ul, 200, 301, 300) // one pixel of overflow is not scrollable either
    fireEvent.scroll(ul)
    expect(ul.style.maskImage).toBe("")
  })

  it("follows the scroll position of a list that appears after loading", () => {
    const onOpenStory = vi.fn()
    const { rerender } = render(<StoryList stories={[]} loading onOpenStory={onOpenStory} />)
    rerender(<StoryList stories={storiesWithCover} loading={false} onOpenStory={onOpenStory} />)

    const ul = getList()
    setLayout(ul, 300, 1000, 300)
    fireEvent.scroll(ul)

    expect(ul.style.maskImage).not.toBe("")
  })

  it("stops following the scroll of a list that was replaced by the loading skeletons", () => {
    const onOpenStory = vi.fn()
    const { rerender } = render(<StoryList stories={storiesWithCover} onOpenStory={onOpenStory} />)
    const replaced = getList()

    rerender(<StoryList stories={storiesWithCover} loading onOpenStory={onOpenStory} />)
    rerender(<StoryList stories={storiesWithCover} onOpenStory={onOpenStory} />)
    const current = getList()
    setLayout(current, 300, 1000, 300)
    fireEvent.scroll(replaced)

    expect(current.style.maskImage).toBe("")
  })

  it("reserves the same slot size for the loading placeholders and the story circles", () => {
    const onOpenStory = vi.fn()
    const { container, rerender } = render(
      <StoryList stories={storiesWithCover} loading onOpenStory={onOpenStory} />
    )
    const placeholder = container.querySelector('[aria-busy="true"][aria-hidden="true"]')
    const placeholderSlot = placeholder?.parentElement as HTMLElement

    rerender(<StoryList stories={storiesWithCover} loading={false} onOpenStory={onOpenStory} />)
    const storySlot = screen.getAllByRole("listitem")[0] as HTMLElement

    for (const property of ["width", "minWidth", "minHeight", "flexBasis"] as const) {
      expect(storySlot.style[property]).not.toBe("")
      expect(placeholderSlot.style[property]).toBe(storySlot.style[property])
    }
  })

  it("captures the pointer once, when the drag passes the threshold", () => {
    render(<StoryList stories={storiesWithCover} onOpenStory={vi.fn()} />)
    const ul = getList()
    const setPointerCapture = vi.spyOn(ul, "setPointerCapture")

    fireEvent.pointerDown(ul, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 4 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 103, pointerId: 4 })
    expect(setPointerCapture).not.toHaveBeenCalled()

    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 90, pointerId: 4 })
    fireEvent.pointerMove(ul, { pointerType: "mouse", clientX: 80, pointerId: 4 })

    expect(setPointerCapture).toHaveBeenCalledTimes(1)
    expect(setPointerCapture).toHaveBeenCalledWith(4)
  })
})
