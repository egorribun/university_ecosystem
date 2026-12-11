import { StrictMode } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppShellProvider } from "@/contexts/AppShellContext"
import type { StoryItem } from "@/types/Story"
import DashboardStories from "../DashboardStories"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { title?: string }) =>
      key === "aria.storyItem" ? `Story: ${options?.title}` : key,
  }),
}))

const story: StoryItem = {
  id: "clock-story",
  title: "Clock story",
  short_text: "A story opened after the application has already been running",
  created_at: "2026-09-01T00:00:00Z",
  published_at: "2026-09-01T00:00:00Z",
  expires_at: "2026-10-01T00:00:00Z",
  is_active: true,
}

let hidden = false

function renderStories() {
  return render(
    <StrictMode>
      <AppShellProvider>
        <DashboardStories stories={[story]} />
      </AppShellProvider>
    </StrictMode>
  )
}

function openStory() {
  fireEvent.click(screen.getByRole("button", { name: "Story: Clock story" }))
  expect(screen.getByRole("dialog", { name: "Clock story" })).toBeInTheDocument()
}

function pointerDown(pointerId = 1) {
  fireEvent.pointerDown(screen.getByRole("heading", { name: "Clock story" }), {
    pointerId,
    pointerType: "touch",
    clientX: 100,
    clientY: 100,
  })
}

function pointerUp(pointerId = 1) {
  fireEvent.pointerUp(screen.getByRole("heading", { name: "Clock story" }), {
    pointerId,
    pointerType: "touch",
    clientX: 100,
    clientY: 100,
  })
}

function visibility(isHidden: boolean) {
  hidden = isHidden
  act(() => document.dispatchEvent(new Event("visibilitychange")))
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

function expectProgress(value: number) {
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(value))
}

describe("DashboardStories real-viewer clock and timer ownership", () => {
  beforeEach(() => {
    hidden = false
    // The application has already been running for a while when the story opens.
    vi.useFakeTimers({ now: 5_000 })
    vi.advanceTimersByTime(5_000)
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
      hidden ? "hidden" : "visible"
    )
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as MediaQueryList
    )
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("measures from the opening instant across repeated interaction pauses", () => {
    renderStories()
    openStory()
    expectProgress(0)
    advance(1300)
    expectProgress(20)
    pointerDown()
    advance(2700)
    // The held story keeps its elapsed time instead of running on.
    expectProgress(20)
    pointerDown(2)
    advance(500)
    pointerUp(2)
    advance(1300)
    expectProgress(40)
    expect(screen.getByRole("dialog", { name: "Clock story" })).toBeInTheDocument()
  })

  it("starts an already-hidden viewer paused and resumes its own zero elapsed time", () => {
    hidden = true
    renderStories()
    openStory()
    advance(7000)
    // A whole story duration passes without progress or an automatic close.
    expectProgress(0)
    expect(screen.getByRole("dialog", { name: "Clock story" })).toBeInTheDocument()
    visibility(false)
    advance(1300)
    expectProgress(20)
  })

  it("retains interaction ownership through hidden and visible transitions before another press", () => {
    renderStories()
    openStory()
    advance(1300)
    pointerDown()
    visibility(true)
    advance(2000)
    visibility(false)
    expectProgress(20)
    advance(1000)
    expectProgress(20)
    pointerDown(2)
    advance(1000)
    pointerUp(2)
    advance(1300)
    expectProgress(40)
  })

  it.each([false, true])(
    "leaves another owner's timer running through cleanup with viewer open=%s",
    (open) => {
      const outsideCallback = vi.fn()
      setTimeout(outsideCallback, 60_000)
      const { unmount } = renderStories()
      if (open) openStory()
      unmount()
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      act(() => vi.advanceTimersByTime(1_000))
      expect(vi.getTimerCount()).toBe(1)
      act(() => vi.advanceTimersByTime(59_000))
      expect(outsideCallback).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    }
  )
})
