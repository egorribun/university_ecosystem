import { StrictMode } from "react"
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

function renderStories() {
  const onStoryOpen = vi.fn()
  const view = render(
    <StrictMode>
      <AppShellProvider>
        <DashboardStories stories={stories} onStoryOpen={onStoryOpen} />
      </AppShellProvider>
    </StrictMode>
  )
  return { ...view, onStoryOpen }
}

function click(name: string) {
  const errors = collectWindowErrors(() => {
    fireEvent.click(screen.getByRole("button", { name }))
  })
  expect(errors).toEqual([])
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

const JSDOM_RENDER_FRAME_MS = Math.ceil(1000 / 60)

function expectSelected(title: string | null) {
  for (const story of stories) {
    const circle = screen.getByRole("button", { name: `Story: ${story.title}` })
    if (story.title === title) expect(circle).toHaveAttribute("data-active", "true")
    else expect(circle).not.toHaveAttribute("data-active")
  }
}

describe("DashboardStories real-child selection and resource boundaries", () => {
  beforeEach(() => {
    // jsdom runs focus bookkeeping on setImmediate/setInterval and its rendering
    // scheduler runs a one-shot 60 Hz focus-fixup frame on setTimeout; faking
    // only the clock the stories use lets the timer count measure them.
    vi.useFakeTimers({ now: 5_000, toFake: ["setTimeout", "clearTimeout", "performance"] })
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

  it("keeps the real circle selection synchronized with navigation, close and reopen", () => {
    const { onStoryOpen } = renderStories()
    expectSelected(null)
    click("Story: One")
    expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument()
    expectSelected("One")
    click("stories.viewer.aria.next")
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
    expectSelected("Two")
    click("stories.viewer.aria.prev")
    expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument()
    expectSelected("One")
    click("stories.viewer.aria.close")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expectSelected(null)
    click("Story: Three")
    expect(screen.getByRole("dialog", { name: "Three" })).toBeInTheDocument()
    expectSelected("Three")
    expect(onStoryOpen.mock.calls).toEqual([[stories[0]], [stories[1]], [stories[0]], [stories[2]]])
  })

  it("leaves another owner's timer in place after the last story completes", () => {
    const { onStoryOpen, unmount } = renderStories()
    click("Story: Three")
    expect(screen.getByRole("dialog", { name: "Three" })).toBeInTheDocument()
    const outsideCallback = vi.fn()
    setTimeout(outsideCallback, 10_000)

    advance(6_500)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(onStoryOpen).toHaveBeenCalledExactlyOnceWith(stories[2])
    // Once the focus trap's zero-delay focus return and jsdom's one-shot 60 Hz
    // focus-fixup frame have run, only the outside timer is left.
    advance(0)
    advance(JSDOM_RENDER_FRAME_MS)
    expect(vi.getTimerCount()).toBe(1)
    expect(outsideCallback).not.toHaveBeenCalled()

    advance(3_500 - JSDOM_RENDER_FRAME_MS)
    expect(outsideCallback).toHaveBeenCalledOnce()
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
