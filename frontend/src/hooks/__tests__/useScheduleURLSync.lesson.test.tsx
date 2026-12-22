import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { useScheduleURLSync } from "@/hooks/useScheduleURLSync"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"

const urlState = vi.hoisted(() => ({
  params: {} as { w?: number; lesson?: string },
  setParam: vi.fn(),
}))
vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: urlState.params, setParam: urlState.setParam }),
}))

const lesson = (id: string): Lesson => ({
  id,
  weekday: "monday",
  parity: "odd",
  start_time: null,
  end_time: null,
})

const lessons = [lesson("first"), lesson("second")]

beforeEach(() => {
  urlState.params = {}
  urlState.setParam.mockReset()
  useScheduleUIStore.getState().setWeekOffset(0)
})

describe("useScheduleURLSync ?lesson=", () => {
  it("hands over the requested lesson once and removes it from the URL", () => {
    urlState.params = { lesson: "second" }
    const open = vi.fn()

    renderHook(() => useScheduleURLSync(lessons, open))

    expect(open).toHaveBeenCalledExactlyOnceWith(lessons[1])
    expect(urlState.setParam).toHaveBeenCalledWith("lesson", undefined)
  })

  it("waits until the schedule holding the lesson has arrived", () => {
    urlState.params = { lesson: "second" }
    const open = vi.fn()
    const { rerender } = renderHook(({ loaded }) => useScheduleURLSync(loaded, open), {
      initialProps: { loaded: [] as Lesson[] },
    })
    expect(open).not.toHaveBeenCalled()
    expect(urlState.setParam).not.toHaveBeenCalledWith("lesson", undefined)

    rerender({ loaded: lessons })

    expect(open).toHaveBeenCalledExactlyOnceWith(lessons[1])
  })

  it("opens another lesson that is asked for later", () => {
    urlState.params = { lesson: "first" }
    const open = vi.fn()
    const { rerender } = renderHook(() => useScheduleURLSync(lessons, open))

    urlState.params = { lesson: "second" }
    rerender()

    expect(open.mock.calls).toEqual([[lessons[0]], [lessons[1]]])
  })

  it.each([
    ["no lesson is asked for", undefined],
    ["the lesson is not in the schedule", "gone"],
  ])("does nothing when %s", (_why, id) => {
    urlState.params = { lesson: id }
    const open = vi.fn()

    renderHook(() => useScheduleURLSync(lessons, open))

    expect(open).not.toHaveBeenCalled()
    expect(urlState.setParam).not.toHaveBeenCalledWith("lesson", undefined)
  })

  it("says once that the link leads nowhere and removes it from the URL", () => {
    urlState.params = { lesson: "gone" }
    const open = vi.fn()
    const missing = vi.fn()

    renderHook(() => useScheduleURLSync(lessons, open, missing))

    expect(missing).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
    expect(urlState.setParam).toHaveBeenCalledExactlyOnceWith("lesson", undefined)
  })

  it("says nothing until the whole schedule is there", () => {
    urlState.params = { lesson: "second" }
    const open = vi.fn()
    const missing = vi.fn()
    const { rerender } = renderHook(
      ({ loaded, settled }) => useScheduleURLSync(loaded, open, settled ? missing : undefined),
      { initialProps: { loaded: [] as Lesson[], settled: false } }
    )

    rerender({ loaded: lessons, settled: true })

    expect(missing).not.toHaveBeenCalled()
    expect(open).toHaveBeenCalledExactlyOnceWith(lessons[1])
  })

  it.each([
    ["no lesson is asked for", undefined],
    ["the lesson is there", "first"],
  ])("does not call the lesson missing when %s", (_why, id) => {
    urlState.params = { lesson: id }
    const missing = vi.fn()

    renderHook(() => useScheduleURLSync(lessons, vi.fn(), missing))

    expect(missing).not.toHaveBeenCalled()
  })

  it("leaves the URL alone on a page that cannot open a lesson", () => {
    urlState.params = { lesson: "first" }

    renderHook(() => useScheduleURLSync(lessons))

    expect(urlState.setParam).not.toHaveBeenCalledWith("lesson", undefined)
  })
})
