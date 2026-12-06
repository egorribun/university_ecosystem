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

const story: StoryItem = {
  id: "release-story",
  title: "Release story",
  short_text: "Playback belongs to active pause owners",
  created_at: "2026-09-01T00:00:00Z",
  published_at: "2026-09-01T00:00:00Z",
  expires_at: "2026-10-01T00:00:00Z",
  is_active: true,
}

let hidden = false

function openStory() {
  render(
    <StrictMode>
      <AppShellProvider>
        <DashboardStories stories={[story]} />
      </AppShellProvider>
    </StrictMode>
  )
  fireEvent.click(screen.getByRole("button", { name: "Story: Release story" }))
  expect(screen.getByRole("dialog", { name: "Release story" })).toBeInTheDocument()
}

function pointer(type: "down" | "up" | "leave" | "cancel") {
  const target = screen.getByRole("heading", { name: "Release story" })
  const errors = collectWindowErrors(() => {
    const event = { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 100 }
    if (type === "down") fireEvent.pointerDown(target, event)
    if (type === "up") fireEvent.pointerUp(target, event)
    if (type === "leave") fireEvent.pointerLeave(target, event)
    if (type === "cancel") fireEvent.pointerCancel(target, event)
  })
  expect(errors).toEqual([])
}

function visibility(value: boolean) {
  hidden = value
  act(() => document.dispatchEvent(new Event("visibilitychange")))
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

// The focus trap defers its focus moves by a zero-delay timer; once those have
// run, any timer left is the playback clock.
function playbackTimers() {
  advance(0)
  return vi.getTimerCount()
}

function expectProgress(value: number) {
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(value))
}

describe("DashboardStories real-viewer interaction release ownership", () => {
  beforeEach(() => {
    hidden = false
    // jsdom keeps its own focus bookkeeping on setImmediate and setInterval;
    // faking only the clock the stories use lets the timer count measure them.
    vi.useFakeTimers({ now: 5_000, toFake: ["setTimeout", "clearTimeout", "performance"] })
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

  it.each(["leave", "up", "cancel"] as const)(
    "keeps the visible playback epoch when pointer %s has no interaction pause owner",
    (release) => {
      openStory()
      advance(1_300)
      expectProgress(20)
      advance(700)
      pointer(release)
      advance(600)
      expectProgress(40)
      expect(screen.getByRole("dialog", { name: "Release story" })).toBeInTheDocument()
    }
  )

  it("preserves newly earned elapsed time through two complete interaction pause cycles", () => {
    openStory()
    advance(1_300)
    pointer("down")
    expect(playbackTimers()).toBe(0)
    advance(2_700)
    pointer("up")
    advance(650)
    expectProgress(28)
    pointer("down")
    expect(playbackTimers()).toBe(0)
    advance(2_350)
    pointer("up")
    advance(650)
    expectProgress(40)
  })

  it("keeps hidden elapsed frozen through repeated releases without an interaction owner", () => {
    openStory()
    advance(1_300)
    visibility(true)
    advance(1_700)
    pointer("up")
    advance(1_000)
    pointer("leave")
    advance(1_000)
    pointer("down")
    advance(1_000)
    visibility(false)
    expect(playbackTimers()).toBe(0)
    advance(1_000)
    expectProgress(20)
    pointer("up")
    advance(650)
    expectProgress(28)
  })

  it("does not count hidden time when an already-hidden viewer gains an interaction owner", () => {
    hidden = true
    openStory()
    expect(playbackTimers()).toBe(0)
    advance(4_000)
    pointer("down")
    advance(1_000)
    visibility(false)
    expect(playbackTimers()).toBe(0)
    advance(1_000)
    pointer("up")
    advance(1_300)
    expectProgress(20)
  })
})
