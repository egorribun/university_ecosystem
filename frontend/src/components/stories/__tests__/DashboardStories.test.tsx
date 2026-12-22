import { useEffect, useState } from "react"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import { AppShellProvider } from "@/contexts/AppShellContext"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"
import DashboardStories from "@/components/stories/DashboardStories"

function makeStory(id: string, title: string): DashboardStory {
  return {
    id,
    title,
    short_text: `${title} summary`,
    created_at: "2026-09-01T00:00:00Z",
    published_at: "2026-09-01T00:00:00Z",
    expires_at: "2026-10-01T00:00:00Z",
    is_active: true,
  }
}

const storyOne = makeStory("one", "Campus welcome")
const storyTwo = makeStory("two", "Library hours")

function pressKey(init: KeyboardEventInit, target: EventTarget = window) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
  const errors = collectWindowErrors(() => {
    act(() => {
      target.dispatchEvent(event)
    })
  })
  return { event, errors }
}

describe("DashboardStories behavioral edge cases", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("leaves Space to native interactive controls without errors and toggles playback elsewhere", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })

    render(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <div>
            <input aria-label="Search input" />
            <select aria-label="Filter select">
              <option value="all">All</option>
            </select>
            <textarea aria-label="Notes field" />
            <div role="button" tabIndex={0}>
              <span>Custom action</span>
            </div>
            <div>Neutral surface</div>
          </div>
          <DashboardStories stories={[storyOne, storyTwo]} />
        </AppShellProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Story: Campus welcome" }))
    const dialog = screen.getByRole("dialog", { name: "Campus welcome" })
    const closeButton = within(dialog).getByRole("button", { name: "Close stories viewer" })

    const spaceControls: HTMLElement[] = [
      closeButton,
      screen.getByLabelText("Search input"),
      screen.getByLabelText("Filter select"),
      screen.getByLabelText("Notes field"),
      screen.getByText("Custom action"),
    ]

    for (const control of spaceControls) {
      const { event, errors } = pressKey({ key: " ", code: "Space" }, control)
      expect(errors).toEqual([])
      expect(event.defaultPrevented).toBe(false)
      expect(within(dialog).getByRole("button", { name: "Pause stories" })).toBeInTheDocument()
    }

    const neutral = screen.getByText("Neutral surface")
    const togglePauseResult = pressKey({ key: " ", code: "Space" }, neutral)
    expect(togglePauseResult.errors).toEqual([])
    expect(togglePauseResult.event.defaultPrevented).toBe(true)
    expect(within(dialog).getByRole("button", { name: "Play stories" })).toBeInTheDocument()
  })

  it("clears viewer selection and user pause when the active story disappears from the collection", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <DashboardStories stories={[storyOne, storyTwo]} />
        </AppShellProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Story: Campus welcome" }))
    expect(screen.getByRole("dialog", { name: "Campus welcome" })).toBeInTheDocument()

    // Pause playback while viewing the first story.
    const { event, errors } = pressKey({ key: "k", code: "KeyK" })
    expect(errors).toEqual([])
    expect(event.defaultPrevented).toBe(true)
    expect(screen.getByRole("button", { name: "Play stories" })).toBeInTheDocument()

    // Removing the active story must fully close the viewer and reset pause state.
    rerender(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <DashboardStories stories={[storyTwo]} />
        </AppShellProvider>
      </I18nextProvider>
    )
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    // Re-adding the removed story must not spontaneously reopen the viewer.
    rerender(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <DashboardStories stories={[storyOne, storyTwo]} />
        </AppShellProvider>
      </I18nextProvider>
    )
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Story: Campus welcome" })).not.toHaveAttribute(
      "data-active"
    )

    // Opening another story starts playing immediately rather than inheriting the cleared pause.
    fireEvent.click(screen.getByRole("button", { name: "Story: Library hours" }))
    const dialog = screen.getByRole("dialog", { name: "Library hours" })
    expect(within(dialog).getByRole("button", { name: "Pause stories" })).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(1300)
    })
    const activeSegment = dialog.querySelector<HTMLElement>(
      '[role="progressbar"][aria-live="polite"]'
    )
    expect(Number(activeSegment?.getAttribute("aria-valuenow"))).toBeGreaterThan(0)
  })

  it("keeps a replacement story open when it is activated right as the missing active story closes", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })

    function ReopenReplacement({ stories }: { stories: DashboardStory[] }) {
      useEffect(() => {
        if (!stories.some((item) => item.id === storyOne.id)) {
          const fallbackButton = document.querySelector<HTMLButtonElement>(
            'button[aria-label="Story: Library hours"]'
          )
          fallbackButton?.click()
        }
      }, [stories])
      return null
    }

    function FeedHarness() {
      const [stories, setStories] = useState<DashboardStory[]>([storyOne, storyTwo])
      return (
        <I18nextProvider i18n={i18n}>
          <AppShellProvider>
            <button type="button" onClick={() => setStories([storyTwo])}>
              Drop first story
            </button>
            <DashboardStories stories={stories} />
            <ReopenReplacement stories={stories} />
          </AppShellProvider>
        </I18nextProvider>
      )
    }

    render(<FeedHarness />)

    fireEvent.click(screen.getByRole("button", { name: "Story: Campus welcome" }))
    expect(screen.getByRole("dialog", { name: "Campus welcome" })).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Drop first story" }))

    const replacementDialog = screen.getByRole("dialog", { name: "Library hours" })
    expect(replacementDialog).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(1300)
    })
    const activeSegment = replacementDialog.querySelector<HTMLElement>(
      '[role="progressbar"][aria-live="polite"]'
    )
    expect(Number(activeSegment?.getAttribute("aria-valuenow"))).toBeGreaterThan(0)
  })

  it("clears interaction pause when the viewer closes while a pointer hold is still active", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    render(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <DashboardStories stories={[storyOne, storyTwo]} />
        </AppShellProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Story: Campus welcome" }))
    const dialog = screen.getByRole("dialog", { name: "Campus welcome" })

    // Hold pointer down on the story content (sets interaction pause), then close without pointerUp.
    fireEvent.pointerDown(within(dialog).getByText("Campus welcome summary"))
    pressKey({ key: "Escape", code: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    // Reopening another story must advance normally rather than remaining frozen.
    fireEvent.click(screen.getByRole("button", { name: "Story: Library hours" }))
    const reopened = screen.getByRole("dialog", { name: "Library hours" })
    act(() => {
      vi.advanceTimersByTime(1300)
    })
    const activeSegment = reopened.querySelector<HTMLElement>(
      '[role="progressbar"][aria-live="polite"]'
    )
    expect(Number(activeSegment?.getAttribute("aria-valuenow"))).toBeGreaterThan(0)
  })

  it("sizes the strip to whole circles only when the dashboard asks for it", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const renderStrip = (fitWholeStories?: boolean) => (
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <DashboardStories stories={[storyOne, storyTwo]} fitWholeStories={fitWholeStories} />
        </AppShellProvider>
      </I18nextProvider>
    )

    const { rerender } = render(renderStrip())
    expect(screen.getByRole("list")).not.toHaveClass("story-strip-whole")

    rerender(renderStrip(true))
    expect(screen.getByRole("list")).toHaveClass("story-strip-whole")
  })
})
