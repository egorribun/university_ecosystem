import { act, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  STORY_PROGRESS_STEP_PERCENT,
  storyProgressStep,
  useStoryPlayback,
  type StoryPlaybackOptions,
} from "../useStoryPlayback"

const DURATION_MS = 6500
const STEP_MS = (DURATION_MS * STORY_PROGRESS_STEP_PERCENT) / 100

function Playback(props: StoryPlaybackOptions) {
  const { progress, runKey, runOffsetMs } = useStoryPlayback(props)
  return (
    <output aria-label="playback">
      {progress}|{runKey}|{runOffsetMs}
    </output>
  )
}

function renderPlayback(initial: Partial<StoryPlaybackOptions> = {}) {
  const onComplete = vi.fn()
  let props: StoryPlaybackOptions = {
    clockKey: "one#1",
    durationMs: DURATION_MS,
    paused: false,
    onComplete,
    ...initial,
  }
  const view = render(<Playback {...props} />)
  return {
    onComplete,
    update(next: Partial<StoryPlaybackOptions>) {
      props = { ...props, ...next }
      view.rerender(<Playback {...props} />)
    },
    unmount: view.unmount,
  }
}

const state = () => {
  const [progress, runKey, offset] = screen.getByLabelText("playback").textContent!.split("|")
  return { progress: Number(progress), runKey, offset: Number(offset) }
}
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))

describe("storyProgressStep", () => {
  it("rounds elapsed time down to whole steps and caps it at the full story", () => {
    expect(STORY_PROGRESS_STEP_PERCENT).toBe(4)
    expect(
      [0, 259, 260, 1300, 1820, 6499, 6500, 9000].map((ms) => storyProgressStep(ms, DURATION_MS))
    ).toEqual([0, 0, 4, 20, 28, 96, 100, 100])
  })
})

describe("useStoryPlayback", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("sleeps until the next progress step instead of polling", () => {
    renderPlayback()
    const startedAt = performance.now()

    act(() => vi.advanceTimersToNextTimer())
    expect(performance.now() - startedAt).toBe(STEP_MS)
    expect(state().progress).toBe(4)

    act(() => vi.advanceTimersToNextTimer())
    expect(performance.now() - startedAt).toBe(STEP_MS * 2)
    expect(state().progress).toBe(8)
  })

  it("publishes one value per step and completes once at the full duration", () => {
    const { onComplete } = renderPlayback()
    expect(state()).toEqual({ progress: 0, runKey: "one#1:0", offset: 0 })
    expect(vi.getTimerCount()).toBe(1)

    advance(STEP_MS - 1)
    expect(state().progress).toBe(0)
    advance(1)
    expect(state().progress).toBe(4)
    advance(1300 - STEP_MS)
    expect(state().progress).toBe(20)

    advance(DURATION_MS - 1300 - 1)
    expect(state().progress).toBe(96)
    expect(onComplete).not.toHaveBeenCalled()
    advance(1)
    expect(onComplete).toHaveBeenCalledOnce()
    // The completing step is the switch: it publishes no further value and
    // leaves no timer behind.
    expect(state().progress).toBe(96)
    expect(vi.getTimerCount()).toBe(0)
    expect(state().runKey).toBe("one#1:0")
  })

  it("holds elapsed time while paused and resumes a fresh run from it", () => {
    const { onComplete, update } = renderPlayback()
    advance(1300)
    expect(state()).toEqual({ progress: 20, runKey: "one#1:0", offset: 0 })

    update({ paused: true })
    expect(vi.getTimerCount()).toBe(0)
    advance(10_000)
    expect(state()).toEqual({ progress: 20, runKey: "one#1:0", offset: 0 })
    expect(onComplete).not.toHaveBeenCalled()

    update({ paused: false })
    // The resumed run restarts the animated bar at the preserved elapsed time.
    expect(state()).toEqual({ progress: 20, runKey: "one#1:1", offset: 1300 })
    advance(STEP_MS * 2)
    expect(state().progress).toBe(28)

    update({ paused: true })
    advance(5_000)
    update({ paused: false })
    expect(state()).toEqual({ progress: 28, runKey: "one#1:2", offset: 1300 + STEP_MS * 2 })
    advance(DURATION_MS - 1300 - STEP_MS * 2)
    expect(onComplete).toHaveBeenCalledOnce()
  })

  it("does not count a pause that starts between steps twice or skip its remainder", () => {
    const { update } = renderPlayback()
    advance(400)
    expect(state().progress).toBe(4)
    update({ paused: true })
    advance(3_000)
    update({ paused: false })
    expect(state().offset).toBe(400)
    // The next step is 520 ms of playback: 120 ms after resuming, not 260.
    advance(119)
    expect(state().progress).toBe(4)
    advance(1)
    expect(state().progress).toBe(8)
  })

  it("starts a new clock key from zero in the render that switches to it", () => {
    const { update } = renderPlayback()
    advance(1300)
    update({ clockKey: "two#2" })
    expect(state()).toEqual({ progress: 0, runKey: "two#2:0", offset: 0 })
    expect(vi.getTimerCount()).toBe(1)
    advance(STEP_MS)
    expect(state().progress).toBe(4)

    // A replay of the same story is a new key as well.
    update({ clockKey: "two#3" })
    expect(state()).toEqual({ progress: 0, runKey: "two#3:0", offset: 0 })
  })

  it("owns no timer while closed and starts a reopened story at zero", () => {
    const { onComplete, update } = renderPlayback({ clockKey: null })
    expect(state()).toEqual({ progress: 0, runKey: "null:0", offset: 0 })
    expect(vi.getTimerCount()).toBe(0)

    update({ clockKey: "one#1" })
    advance(2600)
    expect(state().progress).toBe(40)
    update({ clockKey: null })
    expect(vi.getTimerCount()).toBe(0)
    expect(state().progress).toBe(0)
    advance(DURATION_MS)
    expect(onComplete).not.toHaveBeenCalled()

    update({ clockKey: "one#2" })
    expect(state()).toEqual({ progress: 0, runKey: "one#2:0", offset: 0 })
  })

  it("waits at zero when it starts paused", () => {
    const { update } = renderPlayback({ paused: true })
    expect(vi.getTimerCount()).toBe(0)
    advance(DURATION_MS)
    expect(state()).toEqual({ progress: 0, runKey: "one#1:0", offset: 0 })

    update({ paused: false })
    expect(state()).toEqual({ progress: 0, runKey: "one#1:0", offset: 0 })
    advance(STEP_MS)
    expect(state().progress).toBe(4)
  })

  it("calls the latest completion callback", () => {
    const { onComplete, update } = renderPlayback()
    const latest = vi.fn()
    advance(1300)
    update({ onComplete: latest })
    advance(DURATION_MS)
    expect(onComplete).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledOnce()
  })
})

describe("useStoryPlayback with a late timer", () => {
  let now = 0

  beforeEach(() => {
    now = 0
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    vi.spyOn(performance, "now").mockImplementation(() => now)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("reads the clock on every wake-up, so a late step catches up without drift", () => {
    const { onComplete } = renderPlayback()
    // The main thread was busy: the first step wakes up 740 ms late.
    now = 1000
    act(() => vi.runOnlyPendingTimers())
    expect(state().progress).toBe(12)
    // The next step is still the 1040 ms boundary, not 260 ms after the late wake-up.
    now = 1040
    act(() => vi.runOnlyPendingTimers())
    expect(state().progress).toBe(16)

    // A wake-up after the full duration completes at once.
    now = 9000
    act(() => vi.runOnlyPendingTimers())
    expect(onComplete).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
