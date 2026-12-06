import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppShellProvider } from "@/contexts/AppShellContext"
import useFocusTrap from "@/hooks/useFocusTrap"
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

// Any other dialog that traps focus, such as a confirmation opened over the viewer.
function CoveringDialog({ open }: { open: boolean }) {
  const ref = useFocusTrap<HTMLDivElement>({ active: open, escapeDeactivates: false })
  if (!open) return null
  return (
    <div ref={ref} role="dialog" aria-label="Covering dialog">
      <button type="button">Confirm</button>
    </div>
  )
}

function renderWithCover() {
  const ui = (covered: boolean) => (
    <AppShellProvider>
      <DashboardStories stories={stories} />
      <CoveringDialog open={covered} />
    </AppShellProvider>
  )
  const view = render(ui(false))
  return { ...view, cover: (covered: boolean) => view.rerender(ui(covered)) }
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

function pressKey(key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
  act(() => window.dispatchEvent(event))
  return event
}

function expectStory(title: string, progress: number) {
  const dialog = screen.getByRole("dialog", { name: title })
  expect(dialog.querySelector('[role="progressbar"][aria-live="polite"]')).toHaveAttribute(
    "aria-valuenow",
    String(progress)
  )
}

describe("DashboardStories under a covering dialog", () => {
  beforeEach(() => {
    // jsdom keeps its own focus bookkeeping on setImmediate and setInterval;
    // faking only the clock the stories use keeps it out of the way.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("pauses playback and leaves the keyboard to the dialog until it closes", () => {
    const { cover } = renderWithCover()
    fireEvent.click(screen.getByRole("button", { name: "Story: One" }))
    advance(1_300)
    expectStory("One", 20)

    cover(true)
    expect(screen.getByRole("dialog", { name: "Covering dialog" })).toBeInTheDocument()
    advance(10_000)
    expectStory("One", 20)
    for (const key of ["ArrowRight", "ArrowLeft", "Escape"]) {
      expect(pressKey(key).defaultPrevented).toBe(false)
    }
    expectStory("One", 20)

    cover(false)
    advance(1_300)
    expectStory("One", 40)
    expect(pressKey("ArrowRight").defaultPrevented).toBe(true)
    expectStory("Two", 0)
  })

  it("forgets a cover when the viewer closes under it", () => {
    const { cover } = renderWithCover()
    fireEvent.click(screen.getByRole("button", { name: "Story: Two" }))
    cover(true)
    fireEvent.click(screen.getByRole("button", { name: "stories.viewer.aria.close" }))
    expect(screen.queryByRole("dialog", { name: "Two" })).not.toBeInTheDocument()

    // Reopened above the still-open dialog, the viewer owns focus and plays.
    fireEvent.click(screen.getByRole("button", { name: "Story: One" }))
    advance(1_300)
    expectStory("One", 20)
    expect(pressKey("ArrowRight").defaultPrevented).toBe(true)
    expectStory("Two", 0)
  })
})
