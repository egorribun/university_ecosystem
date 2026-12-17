import { Profiler, useEffect, useState } from "react"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import compiledCss from "@/styles/tailwind.css?inline"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import { AppShellProvider } from "@/contexts/AppShellContext"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import { collectWindowErrors } from "@/tests/helpers/windowErrors"
import DashboardStories from "@/components/stories/DashboardStories"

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
    const i18n = createLazyI18n()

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
              Custom action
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
      screen.getByRole("button", { name: "Custom action" }),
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

  it("leaves whole-circle strip width disabled by default and enables it when fitWholeStories is true", () => {
    const i18n = createLazyI18n()
    const style = document.createElement("style")
    style.textContent = compiledCss
    document.head.append(style)

    try {
      const { rerender } = render(
        <I18nextProvider i18n={i18n}>
          <AppShellProvider>
            <DashboardStories stories={[storyOne, storyTwo]} />
          </AppShellProvider>
        </I18nextProvider>
      )

      const defaultStrip = screen.getByRole("list", { name: "Stories" })
      expect(getComputedStyle(defaultStrip).maxWidth).not.toBe("100%")

      rerender(
        <I18nextProvider i18n={i18n}>
          <AppShellProvider>
            <DashboardStories stories={[storyOne, storyTwo]} fitWholeStories />
          </AppShellProvider>
        </I18nextProvider>
      )

      const fittedStrip = screen.getByRole("list", { name: "Stories" })
      expect(getComputedStyle(fittedStrip).maxWidth).toBe("100%")
    } finally {
      style.remove()
    }
  })

  it("clears viewer selection and user pause when the active story disappears from the collection", () => {
    const i18n = createLazyI18n()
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
    expect(activeSegment).toHaveAttribute("aria-valuenow", "20")
  })

  it("keeps a replacement story open when it is activated right as the missing active story closes", () => {
    const i18n = createLazyI18n()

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
    expect(activeSegment).toHaveAttribute("aria-valuenow", "20")
  })

  it("mounts on a visible document without a redundant visibility re-render", () => {
    const onRender = vi.fn()
    const i18n = i18next.createInstance()
    void i18n.use(initReactI18next).init({
      lng: "en",
      fallbackLng: false,
      ns: ["dashboard"],
      defaultNS: "dashboard",
      resources: { en: { dashboard: enDashboard } },
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })

    render(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <Profiler id="dashboard-stories" onRender={onRender}>
            <DashboardStories stories={[storyOne]} />
          </Profiler>
        </AppShellProvider>
      </I18nextProvider>
    )

    expect(onRender).toHaveBeenCalledTimes(1)
  })
})
