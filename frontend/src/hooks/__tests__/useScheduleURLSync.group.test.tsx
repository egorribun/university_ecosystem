import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { useScheduleURLSync, type LinkedGroupSelection } from "@/hooks/useScheduleURLSync"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"

const urlState = vi.hoisted(() => ({
  params: {} as { lesson?: string; group?: string },
  setParam: vi.fn(),
  setParams: vi.fn(),
}))
vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => urlState,
}))

const lessons: Lesson[] = [
  { id: "taught", weekday: "monday", parity: "odd", start_time: null, end_time: null },
]
const groups = [{ id: "first" }, { id: "linked" }]

const select = vi.fn()
const onMissing = vi.fn()
const open = vi.fn()
const ownMissing = vi.fn()

const selection = (patch: Partial<LinkedGroupSelection> = {}): LinkedGroupSelection => ({
  selected: "first",
  groups,
  select,
  isSettled: true,
  onMissing,
  ...patch,
})

const render = (patch: Partial<LinkedGroupSelection> = {}, loaded: Lesson[] = lessons) =>
  renderHook(({ current, rows }) => useScheduleURLSync(rows, open, ownMissing, current), {
    initialProps: { current: selection(patch), rows: loaded },
  })

beforeEach(() => {
  urlState.params = {}
  urlState.setParam.mockReset()
  urlState.setParams.mockReset()
  for (const mock of [select, onMissing, open, ownMissing]) mock.mockReset()
  useScheduleUIStore.getState().setWeekOffset(0)
})

describe("useScheduleURLSync ?group=", () => {
  it("selects the linked group before it looks for the lesson", () => {
    urlState.params = { group: "linked", lesson: "taught" }
    const view = render()

    expect(select).toHaveBeenCalledExactlyOnceWith("linked")
    expect(open).not.toHaveBeenCalled()
    expect(onMissing).not.toHaveBeenCalled()
    expect(ownMissing).not.toHaveBeenCalled()

    view.rerender({ current: selection({ selected: "linked" }), rows: lessons })

    expect(open).toHaveBeenCalledExactlyOnceWith(lessons[0])
    expect(urlState.setParams).toHaveBeenCalledWith({ lesson: undefined, group: undefined })
  })

  it("leaves the link behind when the viewer picks another group", () => {
    urlState.params = { group: "linked", lesson: "taught" }
    const view = render({ isSettled: false }, [])
    expect(select).toHaveBeenCalledExactlyOnceWith("linked")

    // The linked group is shown, its lessons never arrive.
    view.rerender({ current: selection({ selected: "linked", isSettled: false }), rows: [] })
    view.rerender({ current: selection({ selected: "first", isSettled: false }), rows: [] })

    expect(select).toHaveBeenCalledOnce()
    expect(urlState.setParams).toHaveBeenCalledExactlyOnceWith({
      lesson: undefined,
      group: undefined,
    })
    expect(onMissing).not.toHaveBeenCalled()
  })

  it("applies a link again when it is followed again", () => {
    urlState.params = { group: "linked", lesson: "taught" }
    const view = render({ selected: "linked", isSettled: false }, [])
    const rerender = (selected: string) =>
      view.rerender({ current: selection({ selected, isSettled: false }), rows: [] })

    urlState.params = {}
    rerender("first")
    urlState.params = { group: "linked", lesson: "taught" }
    rerender("first")

    expect(select).toHaveBeenCalledExactlyOnceWith("linked")
    expect(urlState.setParams).not.toHaveBeenCalled()
  })

  it("waits for the groups to arrive", () => {
    urlState.params = { group: "linked", lesson: "taught" }
    render({ selected: null, groups: [] })

    expect(select).not.toHaveBeenCalled()
    expect(onMissing).not.toHaveBeenCalled()
    expect(urlState.setParams).not.toHaveBeenCalled()
  })

  it("reports a lesson the linked group no longer has, once its answer is in", () => {
    urlState.params = { group: "linked", lesson: "gone" }
    const view = render({ selected: "linked", isSettled: false })
    expect(onMissing).not.toHaveBeenCalled()

    view.rerender({ current: selection({ selected: "linked" }), rows: lessons })

    expect(onMissing).toHaveBeenCalledOnce()
    expect(ownMissing).not.toHaveBeenCalled()
    expect(urlState.setParams).toHaveBeenCalledWith({ lesson: undefined, group: undefined })
  })

  it("reports a group that does not exist", () => {
    urlState.params = { group: "gone", lesson: "taught" }
    render()

    expect(select).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    expect(onMissing).toHaveBeenCalledOnce()
  })

  it.each([
    ["is shown", { selected: "linked" }, "linked"],
    ["does not exist", {}, "gone"],
  ])("drops a group asked for alone once it %s", (_why, patch, group) => {
    urlState.params = { group }
    render(patch)

    expect(urlState.setParam).toHaveBeenCalledWith("group", undefined)
    expect(onMissing).not.toHaveBeenCalled()
  })

  it("keeps a group asked for alone until it is selected", () => {
    urlState.params = { group: "linked" }
    render()

    expect(select).toHaveBeenCalledExactlyOnceWith("linked")
    expect(urlState.setParam).not.toHaveBeenCalledWith("group", undefined)
  })

  it("ignores the group of a page that cannot select one", () => {
    urlState.params = { group: "linked", lesson: "taught" }
    renderHook(() => useScheduleURLSync(lessons, open, ownMissing))

    expect(open).not.toHaveBeenCalled()
    expect(ownMissing).not.toHaveBeenCalled()
  })

  it("drops both parameters of a link that arrived after the schedule was open", () => {
    const view = render({ selected: "linked" })

    urlState.params = { group: "linked", lesson: "taught" }
    view.rerender({ current: selection({ selected: "linked" }), rows: lessons })

    expect(urlState.setParams).toHaveBeenCalledExactlyOnceWith({
      lesson: undefined,
      group: undefined,
    })
  })

  it("drops a group-only link once its group is shown", () => {
    urlState.params = { group: "linked" }
    const view = render()
    expect(urlState.setParam).not.toHaveBeenCalled()

    view.rerender({ current: selection({ selected: "linked" }), rows: lessons })

    expect(urlState.setParam).toHaveBeenCalledExactlyOnceWith("group", undefined)
  })
})
