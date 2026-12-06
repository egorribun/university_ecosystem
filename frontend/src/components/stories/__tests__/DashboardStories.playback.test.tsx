import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { StoryItem } from "@/types/Story"

vi.mock("../StoryList", () => ({
  StoryList: ({
    stories,
    onOpenStory,
  }: {
    stories: StoryItem[]
    onOpenStory: (story: StoryItem, index: number) => void
  }) => (
    <>
      {stories.map((story, index) => (
        <button key={story.id} onClick={() => onOpenStory(story, index)}>
          Open {story.title}
        </button>
      ))}
    </>
  ),
}))
vi.mock("../StoryViewer", () => ({
  StoryViewer: ({
    stories,
    activeStoryIndex,
    progress,
    run,
    onClose,
    onPause,
    onResume,
    onNext,
    onPrev,
  }: {
    stories: StoryItem[]
    activeStoryIndex: number | null
    progress: number
    run: { key: string; offsetMs: number; durationMs: number; paused: boolean }
    onClose: () => void
    onPause: () => void
    onResume: () => void
    onNext: () => void
    onPrev: () => void
  }) =>
    activeStoryIndex === null ? null : (
      <section aria-label="Playback">
        <h2>{stories[activeStoryIndex]?.title ?? "Missing story"}</h2>
        <output aria-label="Playback progress">{progress}</output>
        <output aria-label="Playback run">
          {run.key}|{run.offsetMs}|{run.durationMs}|{String(run.paused)}
        </output>
        <button onClick={onClose}>Close</button>
        <button onClick={onPause}>Pause</button>
        <button onClick={onResume}>Resume</button>
        <button onClick={onNext}>Next</button>
        <button onClick={onPrev}>Previous</button>
      </section>
    ),
}))

import DashboardStories from "../DashboardStories"

const stories = [
  { id: "one", title: "One" },
  { id: "two", title: "Two" },
] as StoryItem[]

describe("DashboardStories playback ownership", () => {
  let hidden = false

  beforeEach(() => {
    hidden = false
    vi.useFakeTimers()
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
      hidden ? "hidden" : "visible"
    )
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  const progress = () => Number(screen.getByLabelText("Playback progress").textContent)
  const run = () => screen.getByLabelText("Playback run").textContent
  const visibility = (isHidden: boolean) => {
    hidden = isHidden
    act(() => document.dispatchEvent(new Event("visibilitychange")))
  }

  it("owns no timer while closed and one step timer while a story plays", () => {
    render(<DashboardStories stories={stories} />)
    expect(vi.getTimerCount()).toBe(0)
    advance(10_000)
    expect(screen.queryByRole("region", { name: "Playback" })).not.toBeInTheDocument()

    click("Open One")
    expect(vi.getTimerCount()).toBe(1)
    expect(run()).toBe("one#1:0|0|6500|false")
    advance(1300)
    expect(progress()).toBe(20)
    expect(vi.getTimerCount()).toBe(1)
  })

  it.each(["close", "unmount"])("clears its step timer on %s", (end) => {
    const onStoryOpen = vi.fn()
    const { unmount } = render(<DashboardStories stories={stories} onStoryOpen={onStoryOpen} />)
    click("Open One")
    advance(1300)
    if (end === "close") click("Close")
    else unmount()
    expect(vi.getTimerCount()).toBe(0)
    advance(10_000)
    expect(screen.queryByRole("region", { name: "Playback" })).not.toBeInTheDocument()
    expect(onStoryOpen).toHaveBeenCalledOnce()
  })

  it("advances when a story completes and closes after the last one", () => {
    const onStoryOpen = vi.fn()
    render(<DashboardStories stories={stories} onStoryOpen={onStoryOpen} />)
    click("Open One")
    advance(6499)
    expect(screen.getByRole("heading", { name: "One" })).toBeInTheDocument()
    expect(progress()).toBe(96)

    advance(1)
    expect(screen.getByRole("heading", { name: "Two" })).toBeInTheDocument()
    expect(progress()).toBe(0)
    expect(run()).toBe("two#2:0|0|6500|false")
    expect(onStoryOpen.mock.calls).toEqual([[stories[0]], [stories[1]]])

    advance(6500)
    expect(screen.queryByRole("region", { name: "Playback" })).not.toBeInTheDocument()
    expect(onStoryOpen).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("releases playback when the open story disappears from a shorter collection", () => {
    const { rerender } = render(<DashboardStories stories={stories} />)
    click("Open Two")
    rerender(<DashboardStories stories={[stories[0]!]} />)
    expect(screen.queryByRole("region", { name: "Playback" })).not.toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("restarts playback when a replacement story is opened after the active story disappears", () => {
    const { rerender } = render(<DashboardStories stories={stories} />)
    click("Open One")
    advance(3900)
    expect(progress()).toBe(60)
    rerender(
      <DashboardStories stories={[{ ...stories[0]!, id: "new", title: "New" }, stories[1]!]} />
    )
    expect(screen.queryByRole("region", { name: "Playback" })).not.toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(0)

    click("Open New")
    expect(screen.getByRole("heading", { name: "New" })).toBeInTheDocument()
    expect(progress()).toBe(0)
    expect(vi.getTimerCount()).toBe(1)
    advance(1300)
    expect(progress()).toBe(20)
  })

  it("resumes only after both visibility and interaction pauses are released", () => {
    render(<DashboardStories stories={stories} />)
    click("Open One")
    advance(1300)
    click("Pause")
    expect(run()).toBe("one#1:0|0|6500|true")
    visibility(true)
    advance(2000)
    visibility(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(run()).toBe("one#1:0|0|6500|true")
    advance(7000)
    expect(progress()).toBe(20)

    click("Resume")
    expect(run()).toBe("one#1:1|1300|6500|false")
    advance(1300)
    expect(progress()).toBe(40)
  })

  it.each(["visible", "interaction paused", "hidden"])(
    "restarts the first story's clock on Previous while %s",
    (state) => {
      render(<DashboardStories stories={stories} />)
      click("Open One")
      advance(2600)
      expect(progress()).toBe(40)
      if (state === "interaction paused") click("Pause")
      if (state === "hidden") visibility(true)

      click("Previous")
      expect(progress()).toBe(0)
      expect(run()).toMatch(/^one#2:0\|0\|/)
      expect(screen.getByRole("heading", { name: "One" })).toBeInTheDocument()
      if (state !== "visible") {
        expect(vi.getTimerCount()).toBe(0)
        advance(5000)
        if (state === "interaction paused") click("Resume")
        else visibility(false)
      }
      advance(1300)
      expect(progress()).toBe(20)
    }
  )

  it("starts a reopened viewer from zero after closing mid-story", () => {
    const onStoryOpen = vi.fn()
    render(<DashboardStories stories={stories} onStoryOpen={onStoryOpen} />)
    click("Open One")
    advance(3900)
    click("Close")
    advance(7000)
    click("Open One")
    expect(screen.getByRole("heading", { name: "One" })).toBeInTheDocument()
    expect(progress()).toBe(0)
    expect(run()).toBe("one#2:0|0|6500|false")
    expect(onStoryOpen).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
    advance(1300)
    expect(progress()).toBe(20)
  })

  it("leaves the first story in place and closes after advancing past the last story", () => {
    const onStoryOpen = vi.fn()
    render(<DashboardStories stories={stories} onStoryOpen={onStoryOpen} />)
    click("Open One")
    click("Previous")
    expect(screen.getByRole("heading", { name: "One" })).toBeInTheDocument()
    expect(onStoryOpen).toHaveBeenCalledTimes(1)
    click("Next")
    expect(screen.getByRole("heading", { name: "Two" })).toBeInTheDocument()
    click("Next")
    expect(screen.queryByRole("region", { name: "Playback" })).not.toBeInTheDocument()
    expect(onStoryOpen).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })
})
