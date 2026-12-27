import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppShellProvider } from "@/contexts/AppShellContext"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"
import type { StoryItem } from "@/types/Story"
import DashboardStories from "../DashboardStories"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { title?: string }) =>
      key === "aria.storyItem" ? `Story: ${options?.title}` : key,
  }),
}))

const stories: StoryItem[] = ["One", "Two", "Three"].map((title) => ({
  id: title.toLowerCase(),
  title,
  short_text: title,
  created_at: "2026-09-01T00:00:00Z",
  published_at: "2026-09-01T00:00:00Z",
  expires_at: "2026-10-01T00:00:00Z",
  is_active: true,
}))

function storyAt(index: number): StoryItem {
  const story = stories[index]
  if (!story) throw new Error(`Missing story fixture at index ${index}`)
  return story
}

function renderStories(onStoryOpen = vi.fn()) {
  const ui = (collection: StoryItem[], callback: (story: StoryItem) => void = onStoryOpen) => (
    <AppShellProvider>
      <DashboardStories stories={collection} onStoryOpen={callback} />
    </AppShellProvider>
  )
  const view = render(ui(stories))
  return {
    ...view,
    onStoryOpen,
    replaceStories: (collection: StoryItem[]) => view.rerender(ui(collection)),
    replaceCallback: (callback: (story: StoryItem) => void) => view.rerender(ui(stories, callback)),
  }
}

function openLastStory() {
  fireEvent.click(screen.getByRole("button", { name: "Story: Three" }))
  expect(screen.getByRole("dialog", { name: "Three" })).toBeInTheDocument()
}

function pressKey(key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
  act(() => window.dispatchEvent(event))
  return event
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

const JSDOM_RENDER_FRAME_MS = Math.ceil(1000 / 60)

// Drain both the focus trap's zero-delay focus move and jsdom's one-shot
// 60 Hz focus-fixup frame before counting remaining playback timers.
function settledTimers() {
  advance(0)
  advance(JSDOM_RENDER_FRAME_MS)
  return vi.getTimerCount()
}

function expectActiveProgress(value: number) {
  expect(
    document.querySelector('[role="dialog"] [role="progressbar"][aria-live="polite"]')
  ).toHaveAttribute("aria-valuenow", String(value))
}

describe("DashboardStories real-viewer navigation boundaries", () => {
  beforeEach(() => {
    // jsdom runs focus bookkeeping on setImmediate/setInterval and its rendering
    // scheduler runs a one-shot 60 Hz focus-fixup frame on setTimeout; faking
    // only the clock the stories use lets the timer count measure them.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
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

  it("navigates the real viewer without an optional story callback or uncaught errors", () => {
    render(
      <AppShellProvider>
        <DashboardStories stories={stories} />
      </AppShellProvider>
    )
    const clickWithoutErrors = (name: string) => {
      const errors = collectWindowErrors(() => {
        fireEvent.click(screen.getByRole("button", { name }))
      })
      expect(errors).toEqual([])
    }

    clickWithoutErrors("Story: One")
    expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument()
    clickWithoutErrors("stories.viewer.aria.next")
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
    clickWithoutErrors("stories.viewer.aria.prev")
    expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument()
    clickWithoutErrors("stories.viewer.aria.next")
    clickWithoutErrors("stories.viewer.aria.next")
    expect(screen.getByRole("dialog", { name: "Three" })).toBeInTheDocument()
    clickWithoutErrors("stories.viewer.aria.next")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(settledTimers()).toBe(0)
  })

  it("publishes navigation and a later reopening to the latest real callback", () => {
    const initialCallback = vi.fn()
    const latestCallback = vi.fn()
    const { replaceCallback } = renderStories(initialCallback)
    fireEvent.click(screen.getByRole("button", { name: "Story: One" }))
    expect(initialCallback).toHaveBeenCalledExactlyOnceWith(stories[0])
    replaceCallback(latestCallback)

    const errors = collectWindowErrors(() => {
      fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.next" }))
      expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.prev" }))
      expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.close" }))
      fireEvent.click(screen.getByRole("button", { name: "Story: Three" }))
    })
    expect(errors).toEqual([])
    expect(initialCallback).toHaveBeenCalledTimes(1)
    expect(latestCallback.mock.calls).toEqual([[stories[1]], [stories[0]], [stories[2]]])
    expect(screen.getByRole("dialog", { name: "Three" })).toBeInTheDocument()
  })

  it("keeps the opened story and elapsed playback when a refresh reorders the collection", () => {
    const { replaceStories, onStoryOpen, unmount } = renderStories()
    fireEvent.click(screen.getByRole("button", { name: "Story: Two" }))
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
    advance(1_300)
    expectActiveProgress(20)

    const refreshed = [storyAt(1), storyAt(2), storyAt(0)]
    replaceStories(refreshed)
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Story: Two" })).toHaveAttribute(
      "data-active",
      "true"
    )
    advance(1_300)
    expectActiveProgress(40)

    fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.next" }))
    expect(screen.getByRole("dialog", { name: "Three" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.prev" }))
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
    expect(onStoryOpen.mock.calls).toEqual([[storyAt(1)], [storyAt(2)], [storyAt(1)]])

    unmount()
    expect(settledTimers()).toBe(0)
    expect(pressKey("ArrowRight").defaultPrevented).toBe(false)
  })

  it("closes when a refresh removes the opened story instead of switching to its neighbor", () => {
    const { replaceStories, onStoryOpen } = renderStories()
    fireEvent.click(screen.getByRole("button", { name: "Story: Two" }))
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
    expect(settledTimers()).toBe(1)

    replaceStories([storyAt(0), storyAt(2)])

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Story: Three" })).not.toHaveAttribute("data-active")
    expect(pressKey("ArrowRight").defaultPrevented).toBe(false)
    expect(onStoryOpen.mock.calls).toEqual([[storyAt(1)]])
    expect(settledTimers()).toBe(0)
  })

  it("closes after Next on the final real viewer without reopening another story", () => {
    const { onStoryOpen } = renderStories()
    openLastStory()
    fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.next" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(onStoryOpen).toHaveBeenCalledExactlyOnceWith(stories[2])
    expect(settledTimers()).toBe(0)
  })

  it("closes at the final keyboard boundary and releases shortcut ownership", () => {
    const { onStoryOpen } = renderStories()
    openLastStory()
    expect(pressKey("ArrowRight").defaultPrevented).toBe(true)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(pressKey("ArrowLeft").defaultPrevented).toBe(false)
    expect(onStoryOpen).toHaveBeenCalledExactlyOnceWith(stories[2])
    expect(settledTimers()).toBe(0)
  })

  it("closes when the final story completes and leaves no clock running", () => {
    const { onStoryOpen } = renderStories()
    openLastStory()
    expect(settledTimers()).toBe(1)
    advance(6_499 - JSDOM_RENDER_FRAME_MS)
    expect(screen.getByRole("dialog", { name: "Three" })).toBeInTheDocument()
    expectActiveProgress(96)

    advance(1)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(settledTimers()).toBe(0)
    advance(13_000)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(onStoryOpen).toHaveBeenCalledExactlyOnceWith(stories[2])
  })

  it.each([
    { label: "empty", collection: [] },
    { label: "shorter", collection: stories.slice(0, 1) },
  ])("closes an invalidated real viewer when its collection becomes $label", ({ collection }) => {
    const { replaceStories, onStoryOpen } = renderStories()
    openLastStory()
    replaceStories(collection)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(pressKey("ArrowLeft").defaultPrevented).toBe(false)
    expect(onStoryOpen).toHaveBeenCalledExactlyOnceWith(stories[2])
    expect(settledTimers()).toBe(0)
  })

  it("releases keyboard and clock ownership when an open real viewer unmounts", () => {
    const { unmount, onStoryOpen } = renderStories()
    openLastStory()
    unmount()
    expect(pressKey("ArrowRight").defaultPrevented).toBe(false)
    expect(onStoryOpen).toHaveBeenCalledExactlyOnceWith(stories[2])
    expect(settledTimers()).toBe(0)
  })
})
