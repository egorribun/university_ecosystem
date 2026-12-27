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

const stories: StoryItem[] = ["One", "Two"].map((title) => ({
  id: title.toLowerCase(),
  title,
  short_text: title,
  created_at: "2026-09-01T00:00:00Z",
  published_at: "2026-09-01T00:00:00Z",
  expires_at: "2026-10-01T00:00:00Z",
  is_active: true,
}))

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

const JSDOM_RENDER_FRAME_MS = Math.ceil(1000 / 60)

function isJsdomRenderingFrame(callback: unknown, delay: unknown): boolean {
  return (
    delay === 1000 / 60 &&
    typeof callback === "function" &&
    Function.prototype.toString.call(callback).includes("#updateRendering")
  )
}

describe("DashboardStories invalidated playback acquisition", () => {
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
    // Restore the setTimeout spy before the real timers return, so it cannot
    // reinstall the fake one.
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each([
    { label: "shorter", remaining: stories.slice(0, 1) },
    { label: "empty", remaining: [] },
  ])("does not acquire playback for a $label collection with no active story", ({ remaining }) => {
    const outsideCallback = vi.fn()
    setTimeout(outsideCallback, 10_000)
    const onStoryOpen = vi.fn()
    const ui = (collection: StoryItem[]) => (
      <StrictMode>
        <AppShellProvider>
          <DashboardStories stories={collection} onStoryOpen={onStoryOpen} />
        </AppShellProvider>
      </StrictMode>
    )
    const { rerender, unmount } = render(ui(stories))
    // A closed viewer schedules nothing of its own.
    expect(vi.getTimerCount()).toBe(1)
    expect(
      collectWindowErrors(() => {
        fireEvent.click(screen.getByRole("button", { name: "Story: Two" }))
      })
    ).toEqual([])
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
    advance(0)
    advance(JSDOM_RENDER_FRAME_MS)
    expect(vi.getTimerCount()).toBe(2)

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
    rerender(ui(remaining))

    // Allocation history matters: scheduling and immediately clearing a step
    // for the missing story would still leave the settled queue looking right.
    // Playback steps always wait a positive time; the focus trap's focus
    // return is the only zero-delay timer, and jsdom adds its one-shot 60 Hz
    // rendering frame.
    expect(
      setTimeoutSpy.mock.calls.filter(
        ([callback, delay]) => (delay ?? 0) > 0 && !isJsdomRenderingFrame(callback, delay)
      )
    ).toEqual([])
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    for (const item of remaining) {
      expect(screen.getByRole("button", { name: `Story: ${item.title}` })).not.toHaveAttribute(
        "data-active"
      )
    }
    advance(0)
    advance(JSDOM_RENDER_FRAME_MS)
    expect(vi.getTimerCount()).toBe(1)

    advance(6_500)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(onStoryOpen).toHaveBeenCalledExactlyOnceWith(stories[1])
    expect(outsideCallback).not.toHaveBeenCalled()
    advance(3_500 - 2 * JSDOM_RENDER_FRAME_MS)
    expect(outsideCallback).toHaveBeenCalledOnce()
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
