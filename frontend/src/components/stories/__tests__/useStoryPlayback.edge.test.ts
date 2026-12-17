import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { useStoryPlayback, type StoryPlaybackOptions } from "../useStoryPlayback"

describe("useStoryPlayback — step scheduling cadence", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("advances to the next 4% step on each single scheduled timer wakeup", () => {
    vi.useFakeTimers()
    const onComplete = vi.fn()

    const { result } = renderHook((props: StoryPlaybackOptions) => useStoryPlayback(props), {
      initialProps: {
        clockKey: "story#1",
        durationMs: 1000,
        paused: false,
        onComplete,
      },
    })

    expect(result.current.progress).toBe(0)
    expect(vi.getTimerCount()).toBe(1)

    act(() => {
      vi.advanceTimersToNextTimer()
    })
    expect(result.current.progress).toBe(4)

    act(() => {
      vi.advanceTimersToNextTimer()
    })
    expect(result.current.progress).toBe(8)
    expect(onComplete).not.toHaveBeenCalled()
  })

  it("schedules a single wakeup for the remainder of the current step after resuming", () => {
    vi.useFakeTimers()
    const onComplete = vi.fn()
    const initialProps: StoryPlaybackOptions = {
      clockKey: "story#2",
      durationMs: 1000,
      paused: false,
      onComplete,
    }

    const { result, rerender } = renderHook(
      (props: StoryPlaybackOptions) => useStoryPlayback(props),
      { initialProps }
    )

    act(() => {
      vi.advanceTimersByTime(15)
    })
    expect(result.current.progress).toBe(0)

    rerender({ ...initialProps, paused: true })
    act(() => {
      vi.advanceTimersByTime(500)
    })

    rerender({ ...initialProps, paused: false })
    expect(result.current.runOffsetMs).toBe(15)
    expect(result.current.progress).toBe(0)

    act(() => {
      vi.advanceTimersToNextTimer()
    })
    expect(result.current.progress).toBe(4)

    act(() => {
      vi.advanceTimersByTime(10)
    })
    rerender({ ...initialProps, paused: true })
    rerender({ ...initialProps, paused: false })
    expect(result.current.runOffsetMs).toBe(50)
    expect(result.current.progress).toBe(4)

    act(() => {
      vi.advanceTimersToNextTimer()
    })
    expect(result.current.progress).toBe(8)
  })

  it("waits until the full 4% step interval before waking even if the clock jumps ahead", () => {
    let now = 0
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    vi.spyOn(performance, "now").mockImplementation(() => now)

    const onComplete = vi.fn()
    const { result } = renderHook(() =>
      useStoryPlayback({
        clockKey: "story#3",
        durationMs: 1000,
        paused: false,
        onComplete,
      })
    )

    now = 50
    act(() => {
      vi.advanceTimersByTime(39)
    })
    expect(result.current.progress).toBe(0)

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current.progress).toBe(4)
  })
})
