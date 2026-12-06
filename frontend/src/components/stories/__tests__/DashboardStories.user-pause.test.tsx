import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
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

const PAUSE = "stories.viewer.aria.pause"
const PLAY = "stories.viewer.aria.play"
const PAUSED_STATUS = "stories.viewer.status.paused"

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

function pressKey(init: KeyboardEventInit, target: EventTarget = window) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
  act(() => target.dispatchEvent(event))
  return event
}

const pressK = (init: KeyboardEventInit = {}) => pressKey({ key: "k", code: "KeyK", ...init })
const pressSpace = (target?: EventTarget) => pressKey({ key: " ", code: "Space" }, target)

const dialog = (title: string) => screen.getByRole("dialog", { name: title })
const activeSegment = (title: string) =>
  dialog(title).querySelector<HTMLElement>('[role="progressbar"][aria-live="polite"]')!

function expectStory(title: string, progress: number) {
  expect(activeSegment(title)).toHaveAttribute("aria-valuenow", String(progress))
}

function expectPausedByUser(title: string, paused: boolean) {
  const viewer = within(dialog(title))
  expect(viewer.getByRole("button", { name: paused ? PLAY : PAUSE })).toBeInTheDocument()
  expect(viewer.queryByRole("button", { name: paused ? PAUSE : PLAY })).toBeNull()
  const status = viewer.getByRole("status")
  if (paused) expect(status).toHaveTextContent(PAUSED_STATUS)
  else expect(status).toBeEmptyDOMElement()
  // The animated fill freezes in place rather than restarting.
  const fill = activeSegment(title).firstElementChild as HTMLElement
  expect(fill.style.animationPlayState).toBe(paused ? "paused" : "running")
}

function openStory(title: string) {
  render(
    <AppShellProvider>
      <DashboardStories stories={stories} />
    </AppShellProvider>
  )
  fireEvent.click(screen.getByRole("button", { name: `Story: ${title}` }))
}

describe("DashboardStories pause control (WCAG 2.2.2)", () => {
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

  it("pauses and resumes with the header button, holding the active segment exactly", () => {
    openStory("One")
    advance(1_300)
    expectStory("One", 20)
    expectPausedByUser("One", false)
    const header = within(dialog("One"))
    // The toggle sits beside Close; Close keeps the initial focus.
    expect(header.getByRole("button", { name: PAUSE }).nextElementSibling).toBe(
      header.getByRole("button", { name: "stories.viewer.aria.close" })
    )

    fireEvent.click(header.getByRole("button", { name: PAUSE }))
    expectPausedByUser("One", true)
    advance(10_000)
    expectStory("One", 20)

    fireEvent.click(header.getByRole("button", { name: PLAY }))
    expectPausedByUser("One", false)
    advance(1_300)
    expectStory("One", 40)
  })

  it("toggles with K and with Space outside a button", () => {
    openStory("One")
    advance(1_300)

    expect(pressK().defaultPrevented).toBe(true)
    expectPausedByUser("One", true)
    advance(10_000)
    expectStory("One", 20)

    expect(pressSpace().defaultPrevented).toBe(true)
    expectPausedByUser("One", false)
    advance(1_300)
    expectStory("One", 40)

    // Shift is not a modifier that changes the shortcut.
    expect(pressK({ key: "K", shiftKey: true }).defaultPrevented).toBe(true)
    expectPausedByUser("One", true)
    // K is matched by its position, so a Cyrillic layout toggles too.
    expect(pressK({ key: "л" }).defaultPrevented).toBe(true)
    expectPausedByUser("One", false)
  })

  it("leaves Space to a focused button and ignores held keys and modified chords", () => {
    openStory("One")
    advance(1_300)
    const close = within(dialog("One")).getByRole("button", { name: "stories.viewer.aria.close" })

    expect(pressSpace(close).defaultPrevented).toBe(false)
    for (const init of [{ repeat: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(pressK(init).defaultPrevented).toBe(false)
    }
    expect(pressKey({ key: "Enter", code: "Enter" }).defaultPrevented).toBe(false)
    expectPausedByUser("One", false)
    advance(1_300)
    expectStory("One", 40)
  })

  it("keeps the pause across story switches and a released pointer hold, and forgets it on close", () => {
    openStory("One")
    advance(1_300)
    pressK()

    pressKey({ key: "ArrowRight", code: "ArrowRight" })
    expectStory("Two", 0)
    expectPausedByUser("Two", true)
    advance(10_000)
    expectStory("Two", 0)

    // A pointer hold releases only its own pause.
    const stage = dialog("Two").querySelector('[class*="aspect-9/16"]')!
    fireEvent.pointerDown(stage)
    fireEvent.pointerUp(stage)
    expectPausedByUser("Two", true)
    advance(10_000)
    expectStory("Two", 0)

    pressKey({ key: "Escape", code: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Story: One" }))
    expectPausedByUser("One", false)
    advance(1_300)
    expectStory("One", 20)
  })
})
