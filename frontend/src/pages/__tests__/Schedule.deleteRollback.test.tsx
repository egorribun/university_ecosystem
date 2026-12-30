import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { ownLessonsQueryOptions } from "@/api/hooks/teacherSchedule"
import { setQueryCacheIdentity } from "@/app/queryClient"
import type { Lesson, ScheduleGroup } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import Schedule from "@/pages/Schedule"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { createSyncI18n } from "@/tests/helpers/lazyI18n"
import { deferred } from "@/tests/helpers/testHarness"
import type { UserState } from "@/types/Auth"

const TEACHER_ID = "teacher-1"
const GROUP_1: ScheduleGroup = { id: "group-1", name: "CS-101" }
const GROUP_2: ScheduleGroup = { id: "group-2", name: "CS-202" }

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  delete: vi.fn(),
}))

const onlineMock = vi.hoisted(() => ({ value: true }))

const auth = vi.hoisted(() => ({
  value: {
    user: { id: "teacher-1", role: "teacher", group_id: null } as UserState,
    loading: false,
  },
}))

vi.mock("@/api/client", () => ({
  default: { get: apiMock.get, delete: apiMock.delete },
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth.value }))
vi.mock("@/contexts/AuthBootstrapContext", () => ({ useAuthBootstrapPending: () => false }))
vi.mock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => onlineMock.value }))
vi.mock("@/hooks/useScheduleURLSync", () => ({ useScheduleURLSync: vi.fn() }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
const motionControl = vi.hoisted(() => ({ holdConfirmExit: false }))

vi.mock("framer-motion", async () => {
  const mock = (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
  const { isValidElement, useState } = await import("react")
  function ControlledAnimatePresence({ children }: { children?: ReactNode }) {
    const [heldExitChild, setHeldExitChild] = useState<ReactNode>(null)
    if (
      motionControl.holdConfirmExit &&
      isValidElement(children) &&
      children.key === "confirm-dialog" &&
      heldExitChild === null
    ) {
      setHeldExitChild(children)
    }
    return motionControl.holdConfirmExit ? children || heldExitChild : children
  }
  return { ...mock, AnimatePresence: ControlledAnimatePresence }
})

function makeLesson(
  id: string,
  subject: string,
  weekday: string,
  start_time: string,
  end_time: string,
  group_id = GROUP_1.id
): Lesson {
  return {
    id,
    group_id,
    weekday,
    parity: "both",
    start_time,
    end_time,
    subject,
    teacher: "Ada Lovelace",
    room: "101",
    lesson_type: "lecture",
    creator_id: TEACHER_ID,
  }
}

const lesson1 = makeLesson("lesson-1", "Linear Algebra", "monday", "09:00", "10:30")
const lesson2 = makeLesson("lesson-2", "Quantum Mechanics", "tuesday", "11:00", "12:30")
const lesson3 = makeLesson("lesson-3", "Operating Systems", "wednesday", "13:00", "14:30")
const group2Lesson = makeLesson("lesson-4", "Databases", "monday", "09:00", "10:30", GROUP_2.id)

let activeClient: QueryClient | null = null
let originalResizeObserver: typeof globalThis.ResizeObserver

function renderTree(client: QueryClient, i18n: ReturnType<typeof createSyncI18n>) {
  return (
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="UTC">
          <Schedule />
        </CampusTimezoneProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

function renderSchedule(
  lessonsByGroup: Record<string, Lesson[]>,
  groups: ScheduleGroup[] = [GROUP_1]
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  activeClient = client
  client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
  for (const [groupId, lessons] of Object.entries(lessonsByGroup)) {
    client.setQueryData(pageScheduleQueryOptions(groupId, false, "en").queryKey, lessons)
  }
  const i18n = createSyncI18n(
    { en: { schedule: enSchedule, common: enCommon } },
    { language: "en", ns: ["schedule", "common"], defaultNS: "common" }
  )
  const result = render(renderTree(client, i18n))
  return {
    client,
    rerender: () => result.rerender(renderTree(client, i18n)),
  }
}

const timetable = () => screen.getByRole("grid", { name: enSchedule.title.default })

function scheduleGetCalls(groupId = GROUP_1.id) {
  return apiMock.get.mock.calls.filter(([url]) => url === `/schedule/${groupId}`)
}

function openDeleteDialog(lessonId: string): HTMLElement {
  const button = document.getElementById(`delete-lesson-${lessonId}`)
  if (!button) throw new Error(`Delete button not found for ${lessonId}`)
  fireEvent.click(button)
  return screen.getByRole("alertdialog", { name: enSchedule.confirm.deleteTitle })
}

function confirmDelete(lessonId: string): void {
  const dialog = openDeleteDialog(lessonId)
  fireEvent.click(within(dialog).getByRole("button", { name: enSchedule.confirm.deleteConfirm }))
}

async function expectDeleteErrorAlert() {
  await waitFor(() => {
    expect(screen.getByRole("alert")).toHaveTextContent(enSchedule.snackbar.deleteError)
  })
}

describe("Schedule delete rollback", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))
    originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    apiMock.get.mockReset()
    apiMock.delete.mockReset()
    motionControl.holdConfirmExit = false
    onlineMock.value = true
    auth.value = {
      user: { id: TEACHER_ID, role: "teacher", group_id: null } as UserState,
      loading: false,
    }
    localStorage.clear()
    acceptBrowserSessionGeneration()
    setQueryCacheIdentity(null)
    useScheduleUIStore.getState().resetPreferences()
    useAuthStore.setState({ user: auth.value.user, loading: false })
  })

  afterEach(() => {
    cleanup()
    motionControl.holdConfirmExit = false
    activeClient?.clear()
    activeClient = null
    vi.useRealTimers()
    globalThis.ResizeObserver = originalResizeObserver
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    useScheduleUIStore.getState().resetPreferences()
    localStorage.clear()
  })

  it("restores only the failed lesson when an earlier delete fails after a later delete succeeds", async () => {
    const deleteFirst = deferred<unknown>()
    const deleteSecond = deferred<unknown>()
    const refetchAfterSecond = deferred<{ data: Lesson[] }>()

    apiMock.delete.mockImplementation((url: string) => {
      if (url === "/schedule/lesson-1") return deleteFirst.promise
      if (url === "/schedule/lesson-2") return deleteSecond.promise
      return Promise.resolve({})
    })
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1] })
      if (url === "/schedule/group-1") return refetchAfterSecond.promise
      return Promise.resolve({ data: [] })
    })

    renderSchedule({ [GROUP_1.id]: [lesson1, lesson2] })
    expect(within(timetable()).getByText("Linear Algebra")).toBeInTheDocument()
    expect(within(timetable()).getByText("Quantum Mechanics")).toBeInTheDocument()

    confirmDelete("lesson-1")
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()
    expect(within(timetable()).getByText("Quantum Mechanics")).toBeInTheDocument()

    confirmDelete("lesson-2")
    expect(within(timetable()).queryByText("Quantum Mechanics")).not.toBeInTheDocument()

    await act(async () => {
      deleteSecond.resolve({})
    })
    await waitFor(() => {
      expect(scheduleGetCalls()).toHaveLength(1)
    })

    await act(async () => {
      deleteFirst.reject(new Error("delete failed"))
    })

    await expectDeleteErrorAlert()
    expect(within(timetable()).getByText("Linear Algebra")).toBeInTheDocument()
    expect(within(timetable()).queryByText("Quantum Mechanics")).not.toBeInTheDocument()
  })

  it("keeps an earlier deleted lesson removed when deleting another lesson offline", async () => {
    const deleteFirst = deferred<unknown>()
    apiMock.delete.mockReturnValueOnce(deleteFirst.promise)

    const { rerender } = renderSchedule({ [GROUP_1.id]: [lesson1, lesson2] })
    confirmDelete("lesson-1")
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()

    onlineMock.value = false
    rerender()

    confirmDelete("lesson-2")

    await expectDeleteErrorAlert()
    expect(within(timetable()).getByText("Quantum Mechanics")).toBeInTheDocument()
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()
    expect(apiMock.delete).toHaveBeenCalledTimes(1)
    expect(apiMock.delete).toHaveBeenCalledWith("/schedule/lesson-1")
  })

  it("does not bring back a lesson removed from the cache before an offline rollback", async () => {
    onlineMock.value = false
    const { client } = renderSchedule({ [GROUP_1.id]: [lesson1, lesson2] })

    const dialog = openDeleteDialog("lesson-2")
    const confirmButton = within(dialog).getByRole("button", {
      name: enSchedule.confirm.deleteConfirm,
    })

    act(() => {
      client.setQueryData(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey, [lesson2])
      fireEvent.click(confirmButton)
    })

    await expectDeleteErrorAlert()
    expect(within(timetable()).getByText("Quantum Mechanics")).toBeInTheDocument()
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()
    expect(apiMock.delete).not.toHaveBeenCalled()
  })

  it("refetches instead of restoring a stale snapshot after an authoritative refetch completed", async () => {
    const deleteFirst = deferred<unknown>()
    const deleteSecond = deferred<unknown>()
    const refetchAfterSecond = deferred<{ data: Lesson[] }>()
    let groupFetchCount = 0

    apiMock.delete.mockImplementation((url: string) => {
      if (url === "/schedule/lesson-1") return deleteFirst.promise
      if (url === "/schedule/lesson-2") return deleteSecond.promise
      return Promise.resolve({})
    })
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1] })
      if (url === "/schedule/group-1") {
        groupFetchCount += 1
        if (groupFetchCount === 1) return refetchAfterSecond.promise
        return Promise.resolve({ data: [lesson1] })
      }
      return Promise.resolve({ data: [] })
    })

    renderSchedule({ [GROUP_1.id]: [lesson1, lesson2] })
    confirmDelete("lesson-1")
    confirmDelete("lesson-2")

    await act(async () => {
      deleteSecond.resolve({})
    })
    await waitFor(() => {
      expect(scheduleGetCalls()).toHaveLength(1)
    })

    await act(async () => {
      refetchAfterSecond.resolve({ data: [lesson1] })
    })
    await waitFor(() => {
      expect(within(timetable()).getByText("Linear Algebra")).toBeInTheDocument()
    })

    await act(async () => {
      deleteFirst.reject(new Error("delete failed"))
    })

    await expectDeleteErrorAlert()
    await waitFor(() => {
      expect(scheduleGetCalls()).toHaveLength(2)
    })
    expect(within(timetable()).getAllByText("Linear Algebra")).toHaveLength(1)
    expect(within(timetable()).queryByText("Quantum Mechanics")).not.toBeInTheDocument()
  })

  it("invalidates the original group without changing the newly selected group when a delete fails", async () => {
    const deleteFirst = deferred<unknown>()
    apiMock.delete.mockReturnValueOnce(deleteFirst.promise)
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1, GROUP_2] })
      if (url === "/schedule/group-1") return Promise.resolve({ data: [lesson1] })
      if (url === "/schedule/group-2") return Promise.resolve({ data: [group2Lesson] })
      return Promise.resolve({ data: [] })
    })

    const ownLessonsKey = ownLessonsQueryOptions(TEACHER_ID, "en").queryKey
    const { client } = renderSchedule({ [GROUP_1.id]: [lesson1], [GROUP_2.id]: [group2Lesson] }, [
      GROUP_1,
      GROUP_2,
    ])
    client.setQueryData(ownLessonsKey, [lesson1])
    expect(within(timetable()).getByText("Linear Algebra")).toBeInTheDocument()

    confirmDelete("lesson-1")
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("combobox", { name: enSchedule.form.groupLabel }))
    fireEvent.click(screen.getByRole("option", { name: GROUP_2.name }))
    await waitFor(() => {
      expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    })

    await act(async () => {
      deleteFirst.reject(new Error("delete failed"))
    })

    await expectDeleteErrorAlert()
    expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()
    expect(
      client.getQueryState(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey)
        ?.isInvalidated
    ).toBe(true)
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(true)
  })

  it("invalidates original group and own lessons when delete succeeds after switch", async () => {
    const deleteFirst = deferred<unknown>()
    apiMock.delete.mockReturnValueOnce(deleteFirst.promise)
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1, GROUP_2] })
      if (url === "/schedule/group-1") return Promise.resolve({ data: [lesson1] })
      if (url === "/schedule/group-2") return Promise.resolve({ data: [group2Lesson] })
      if (url === "/schedule/mine") return Promise.resolve({ data: [lesson1] })
      return Promise.resolve({ data: [] })
    })

    const ownLessonsKey = ownLessonsQueryOptions(TEACHER_ID, "en").queryKey
    const { client } = renderSchedule({ [GROUP_1.id]: [lesson1], [GROUP_2.id]: [group2Lesson] }, [
      GROUP_1,
      GROUP_2,
    ])
    client.setQueryData(ownLessonsKey, [lesson1])
    expect(within(timetable()).getByText("Linear Algebra")).toBeInTheDocument()

    confirmDelete("lesson-1")
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("combobox", { name: enSchedule.form.groupLabel }))
    fireEvent.click(screen.getByRole("option", { name: GROUP_2.name }))
    await waitFor(() => {
      expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    })

    await act(async () => {
      deleteFirst.resolve({})
    })

    await waitFor(() => {
      expect(
        screen
          .getAllByRole("status")
          .some((el) => el.textContent?.includes(enSchedule.snackbar.deleted))
      ).toBe(true)
    })
    expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    expect(
      client.getQueryState(pageScheduleQueryOptions(GROUP_2.id, false, "en").queryKey)
        ?.isInvalidated
    ).toBe(false)
    expect(
      client.getQueryState(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey)
        ?.isInvalidated
    ).toBe(true)
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(true)

    fireEvent.click(screen.getByRole("combobox", { name: enSchedule.form.groupLabel }))
    fireEvent.click(screen.getByRole("option", { name: GROUP_1.name }))
    await waitFor(() => {
      expect(scheduleGetCalls(GROUP_1.id).length).toBeGreaterThanOrEqual(1)
    })
  })

  it("does not re-add a lesson that was already missing from the cache before confirmation", async () => {
    apiMock.delete.mockRejectedValueOnce(new Error("delete failed"))

    const { client } = renderSchedule({ [GROUP_1.id]: [lesson1, lesson2] })
    const dialog = openDeleteDialog("lesson-1")
    const confirmButton = within(dialog).getByRole("button", {
      name: enSchedule.confirm.deleteConfirm,
    })

    act(() => {
      client.setQueryData(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey, [lesson2])
      fireEvent.click(confirmButton)
    })

    await expectDeleteErrorAlert()
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()
    expect(within(timetable()).getByText("Quantum Mechanics")).toBeInTheDocument()
  })

  it("does not duplicate a lesson that was manually restored to the cache before failure", async () => {
    const deleteFirst = deferred<unknown>()
    apiMock.delete.mockReturnValueOnce(deleteFirst.promise)

    const { client } = renderSchedule({ [GROUP_1.id]: [lesson1, lesson2] })
    confirmDelete("lesson-1")
    expect(within(timetable()).queryByText("Linear Algebra")).not.toBeInTheDocument()

    act(() => {
      client.setQueryData(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey, [
        lesson1,
        lesson2,
      ])
    })
    await waitFor(() => {
      expect(within(timetable()).getAllByText("Linear Algebra")).toHaveLength(1)
    })

    await act(async () => {
      deleteFirst.reject(new Error("delete failed"))
    })

    await expectDeleteErrorAlert()
    expect(within(timetable()).getAllByText("Linear Algebra")).toHaveLength(1)
    expect(within(timetable()).getAllByText("Quantum Mechanics")).toHaveLength(1)
    expect(scheduleGetCalls()).toHaveLength(0)
  })

  it("inserts a failed last-lesson delete back at the end of the remaining lessons", async () => {
    const deleteLast = deferred<unknown>()
    const deleteMiddle = deferred<unknown>()
    const refetchAfterMiddle = deferred<{ data: Lesson[] }>()

    apiMock.delete.mockImplementation((url: string) => {
      if (url === "/schedule/lesson-3") return deleteLast.promise
      if (url === "/schedule/lesson-2") return deleteMiddle.promise
      return Promise.resolve({})
    })
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1] })
      if (url === "/schedule/group-1") return refetchAfterMiddle.promise
      return Promise.resolve({ data: [] })
    })

    const { client } = renderSchedule({ [GROUP_1.id]: [lesson1, lesson2, lesson3] })
    expect(within(timetable()).getByText("Operating Systems")).toBeInTheDocument()

    confirmDelete("lesson-3")
    expect(within(timetable()).queryByText("Operating Systems")).not.toBeInTheDocument()

    confirmDelete("lesson-2")
    expect(within(timetable()).queryByText("Quantum Mechanics")).not.toBeInTheDocument()

    await act(async () => {
      deleteMiddle.resolve({})
    })
    await waitFor(() => {
      expect(scheduleGetCalls()).toHaveLength(1)
    })

    await act(async () => {
      deleteLast.reject(new Error("delete failed"))
    })

    await expectDeleteErrorAlert()
    expect(within(timetable()).getAllByText("Linear Algebra")).toHaveLength(1)
    expect(within(timetable()).getAllByText("Operating Systems")).toHaveLength(1)
    expect(within(timetable()).queryByText("Quantum Mechanics")).not.toBeInTheDocument()
    expect(
      client
        .getQueryData<Lesson[]>(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey)
        ?.map((lesson) => lesson.id)
    ).toEqual(["lesson-1", "lesson-3"])
  })

  it("ignores a second confirm click while the delete confirmation dialog is exiting", async () => {
    motionControl.holdConfirmExit = true
    let deleteCalls = 0
    apiMock.delete.mockImplementation((url: string) => {
      deleteCalls += 1
      if (url === "/schedule/null") {
        return Promise.reject(new Error("422 Unprocessable Entity"))
      }
      if (deleteCalls > 1) {
        return Promise.reject(new Error("404 Not Found"))
      }
      return Promise.resolve({})
    })
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1] })
      if (url === "/schedule/group-1") return Promise.resolve({ data: [] })
      return Promise.resolve({ data: [] })
    })

    renderSchedule({ [GROUP_1.id]: [lesson1] })
    const dialog = openDeleteDialog("lesson-1")
    const confirmButton = within(dialog).getByRole("button", {
      name: enSchedule.confirm.deleteConfirm,
    })

    fireEvent.click(confirmButton)
    fireEvent.click(confirmButton)

    expect(apiMock.delete).toHaveBeenCalledTimes(1)
    expect(apiMock.delete).toHaveBeenCalledWith("/schedule/lesson-1")
    expect(apiMock.delete).not.toHaveBeenCalledWith("/schedule/null")
    await waitFor(() => {
      expect(
        screen
          .getAllByRole("status")
          .some((el) => el.textContent?.includes(enSchedule.snackbar.deleted))
      ).toBe(true)
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
