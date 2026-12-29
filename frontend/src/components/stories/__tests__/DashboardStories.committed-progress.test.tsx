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

function activeProgress() {
  return document.querySelector('[role="dialog"] [role="progressbar"][aria-live="polite"]')
}

describe("DashboardStories committed progress contract", () => {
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
    try {
      cleanup()
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it("commits zero progress during real viewer navigation", () => {
    const { unmount } = render(
      <StrictMode>
        <AppShellProvider>
          <DashboardStories stories={stories} />
        </AppShellProvider>
      </StrictMode>
    )
    fireEvent.click(screen.getByRole("button", { name: "Story: One" }))
    expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument()
    expect(activeProgress()).toHaveAttribute("aria-valuenow", "0")
    advance(2_600)
    expect(activeProgress()).toHaveAttribute("aria-valuenow", "40")

    fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.next" }))
    expect(screen.getByRole("dialog", { name: "Two" })).toBeInTheDocument()
    expect(activeProgress()).toHaveAttribute("aria-valuenow", "0")
    advance(1_300)
    expect(activeProgress()).toHaveAttribute("aria-valuenow", "20")
    fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.prev" }))
    expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument()
    expect(activeProgress()).toHaveAttribute("aria-valuenow", "0")
    unmount()
    // Only the focus trap's zero-delay focus return and jsdom's one-shot 60 Hz
    // focus-fixup frame remain, and nothing follows them.
    advance(0)
    advance(JSDOM_RENDER_FRAME_MS)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("commits zero progress when reopening a played story", () => {
    const { unmount } = render(
      <StrictMode>
        <AppShellProvider>
          <DashboardStories stories={stories} />
        </AppShellProvider>
      </StrictMode>
    )
    fireEvent.click(screen.getByRole("button", { name: "Story: One" }))
    expect(activeProgress()).toHaveAttribute("aria-valuenow", "0")
    advance(2_600)
    expect(activeProgress()).toHaveAttribute("aria-valuenow", "40")

    fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.close" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Story: One" }))
    expect(screen.getByRole("dialog", { name: "One" })).toBeInTheDocument()
    expect(activeProgress()).toHaveAttribute("aria-valuenow", "0")
    unmount()
    // Only the focus trap's zero-delay focus return and jsdom's one-shot 60 Hz
    // focus-fixup frame remain, and nothing follows them.
    advance(0)
    advance(JSDOM_RENDER_FRAME_MS)
    expect(vi.getTimerCount()).toBe(0)
  })
})
