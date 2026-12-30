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
  patch: vi.fn(),
  post: vi.fn(),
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
  default: {
    get: apiMock.get,
    patch: apiMock.patch,
    post: apiMock.post,
    delete: apiMock.delete,
  },
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth.value }))
vi.mock("@/contexts/AuthBootstrapContext", () => ({ useAuthBootstrapPending: () => false }))
vi.mock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => onlineMock.value }))
vi.mock("@/hooks/useScheduleURLSync", () => ({ useScheduleURLSync: vi.fn() }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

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
const group2Lesson = makeLesson("lesson-4", "Databases", "monday", "09:00", "10:30", GROUP_2.id)

let activeClient: QueryClient | null = null
let originalResizeObserver: typeof globalThis.ResizeObserver

function renderSchedule(
  lessonsByGroup: Record<string, Lesson[]>,
  groups: ScheduleGroup[] = [GROUP_1],
  initialCache?: (client: QueryClient) => void
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  activeClient = client
  client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
  for (const [groupId, lessons] of Object.entries(lessonsByGroup)) {
    client.setQueryData(pageScheduleQueryOptions(groupId, false, "en").queryKey, lessons)
  }
  initialCache?.(client)
  const i18n = createSyncI18n(
    { en: { schedule: enSchedule, common: enCommon } },
    { language: "en", ns: ["schedule", "common"], defaultNS: "common" }
  )
  render(
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="UTC">
          <Schedule />
        </CampusTimezoneProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
  return { client }
}

const timetable = () => screen.getByRole("grid", { name: enSchedule.title.default })

function scheduleGetCalls(groupId = GROUP_1.id) {
  return apiMock.get.mock.calls.filter(([url]) => url === `/schedule/${groupId}`)
}

function selectGroup(groupName: string): void {
  fireEvent.click(screen.getByRole("combobox", { name: enSchedule.form.groupLabel }))
  fireEvent.click(screen.getByRole("option", { name: groupName }))
}

function openAddDialog(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Add lesson for Monday" }))
  return screen.getByRole("dialog", { name: enSchedule.dialog.addTitle })
}

function confirmDelete(lessonId: string): void {
  const button = document.getElementById(`delete-lesson-${lessonId}`)
  if (!button) throw new Error(`Delete button not found for ${lessonId}`)
  fireEvent.click(button)
  const dialog = screen.getByRole("alertdialog", { name: enSchedule.confirm.deleteTitle })
  fireEvent.click(within(dialog).getByRole("button", { name: enSchedule.confirm.deleteConfirm }))
}

function editAndSubmitLesson(lessonName: RegExp, nextSubject: string): void {
  fireEvent.click(within(timetable()).getByRole("button", { name: lessonName }))
  const detailsDialog = screen.getByRole("dialog", { name: lessonName })
  fireEvent.click(within(detailsDialog).getByRole("button", { name: enCommon.buttons.edit }))
  const editDialog = screen.getByRole("dialog", { name: enSchedule.dialog.editTitle })
  fireEvent.change(within(editDialog).getByLabelText(enSchedule.form.subject), {
    target: { value: nextSubject },
  })
  fireEvent.click(within(editDialog).getByRole("button", { name: enCommon.buttons.save }))
}

function fillAndSubmitAddDialog(subject: string, startTime: string, endTime: string): void {
  const dialog = openAddDialog()
  fireEvent.change(within(dialog).getByLabelText(enSchedule.form.subject), {
    target: { value: subject },
  })
  fireEvent.change(within(dialog).getByLabelText(enSchedule.form.startTime), {
    target: { value: startTime },
  })
  fireEvent.change(within(dialog).getByLabelText(enSchedule.form.endTime), {
    target: { value: endTime },
  })
  fireEvent.click(within(dialog).getByRole("button", { name: enSchedule.buttons.add }))
}

async function expectStatusMessage(message: string) {
  await waitFor(() => {
    expect(screen.getAllByRole("status").some((el) => el.textContent?.includes(message))).toBe(true)
  })
}

describe("Schedule save after switch", () => {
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
    apiMock.patch.mockReset()
    apiMock.post.mockReset()
    apiMock.delete.mockReset()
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
    activeClient?.clear()
    activeClient = null
    vi.useRealTimers()
    globalThis.ResizeObserver = originalResizeObserver
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    useScheduleUIStore.getState().resetPreferences()
    localStorage.clear()
  })

  it("invalidates original group and own lessons when edit save succeeds after switching groups", async () => {
    const saveEdit = deferred<unknown>()
    apiMock.patch.mockReturnValueOnce(saveEdit.promise)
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

    editAndSubmitLesson(/Linear Algebra/, "Linear Algebra II")
    await waitFor(() => {
      expect(apiMock.patch).toHaveBeenCalledTimes(1)
    })

    selectGroup(GROUP_2.name)
    await waitFor(() => {
      expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    })

    await act(async () => {
      saveEdit.resolve({})
    })

    await expectStatusMessage(enSchedule.snackbar.updated)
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

    selectGroup(GROUP_1.name)
    await waitFor(() => {
      expect(scheduleGetCalls(GROUP_1.id).length).toBeGreaterThanOrEqual(1)
    })
  })

  it("invalidates original group and own lessons when add save succeeds after switching groups", async () => {
    const saveAdd = deferred<unknown>()
    apiMock.post.mockReturnValueOnce(saveAdd.promise)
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

    fillAndSubmitAddDialog("Algorithms", "14:00", "15:30")
    await waitFor(() => {
      expect(apiMock.post).toHaveBeenCalledTimes(1)
    })

    selectGroup(GROUP_2.name)
    await waitFor(() => {
      expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    })

    await act(async () => {
      saveAdd.resolve({})
    })

    await expectStatusMessage(enSchedule.snackbar.added)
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

    selectGroup(GROUP_1.name)
    await waitFor(() => {
      expect(scheduleGetCalls(GROUP_1.id).length).toBeGreaterThanOrEqual(1)
    })
  })

  it("refreshes the active group and own lessons when edit and add succeed on the same group", async () => {
    const updatedLesson1: Lesson = { ...lesson1, subject: "Linear Algebra II" }
    const addedLesson = makeLesson("lesson-5", "Algorithms", "monday", "14:00", "15:30")
    const editRefetch = deferred<{ data: Lesson[] }>()
    const addRefetch = deferred<{ data: Lesson[] }>()
    let groupScheduleCalls = 0

    apiMock.patch.mockResolvedValueOnce({ data: {} })
    apiMock.post.mockResolvedValueOnce({ data: {} })
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1] })
      if (url === "/schedule/group-1") {
        groupScheduleCalls += 1
        if (groupScheduleCalls === 1) return editRefetch.promise
        if (groupScheduleCalls === 2) return addRefetch.promise
        return Promise.resolve({ data: [updatedLesson1, addedLesson] })
      }
      if (url === "/schedule/mine") return Promise.resolve({ data: [updatedLesson1] })
      return Promise.resolve({ data: [] })
    })

    const ownLessonsKey = ownLessonsQueryOptions(TEACHER_ID, "en").queryKey
    const { client } = renderSchedule({ [GROUP_1.id]: [lesson1] })
    client.setQueryData(ownLessonsKey, [lesson1])
    expect(within(timetable()).getByText("Linear Algebra")).toBeInTheDocument()

    editAndSubmitLesson(/Linear Algebra/, "Linear Algebra II")
    await expectStatusMessage(enSchedule.snackbar.updated)
    expect(apiMock.patch).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(scheduleGetCalls(GROUP_1.id)).toHaveLength(1)
    })
    expect(
      client.getQueryState(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey)
        ?.isInvalidated
    ).toBe(true)
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(true)

    await act(async () => {
      editRefetch.resolve({ data: [updatedLesson1] })
    })
    await waitFor(() => {
      expect(
        client.getQueryState(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey)
          ?.isInvalidated
      ).toBe(false)
    })
    await act(async () => {
      await client.fetchQuery({ ...ownLessonsQueryOptions(TEACHER_ID, "en"), staleTime: 0 })
    })
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(false)

    fillAndSubmitAddDialog("Algorithms", "14:00", "15:30")
    await expectStatusMessage(enSchedule.snackbar.added)
    expect(apiMock.post).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(scheduleGetCalls(GROUP_1.id)).toHaveLength(2)
    })
    expect(
      client.getQueryState(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey)
        ?.isInvalidated
    ).toBe(true)
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(true)

    await act(async () => {
      addRefetch.resolve({ data: [updatedLesson1, addedLesson] })
    })
    await waitFor(() => {
      expect(
        client.getQueryState(pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey)
          ?.isInvalidated
      ).toBe(false)
    })
    expect(within(timetable()).getByText("Algorithms")).toBeInTheDocument()
  })

  it("invalidates original group on delete after switch during placeholder data", async () => {
    const loadGroup1En = deferred<{ data: Lesson[] }>()
    const deleteLesson = deferred<unknown>()
    apiMock.delete.mockReturnValueOnce(deleteLesson.promise)
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1, GROUP_2] })
      if (url === "/schedule/group-1") return loadGroup1En.promise
      if (url === "/schedule/group-2") return Promise.resolve({ data: [group2Lesson] })
      if (url === "/schedule/mine") return Promise.resolve({ data: [lesson1] })
      return Promise.resolve({ data: [] })
    })

    const group1RuKey = pageScheduleQueryOptions(GROUP_1.id, false, "ru").queryKey
    const group1EnKey = pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey
    const group2EnKey = pageScheduleQueryOptions(GROUP_2.id, false, "en").queryKey
    const ownLessonsKey = ownLessonsQueryOptions(TEACHER_ID, "en").queryKey
    const { client } = renderSchedule(
      { [GROUP_2.id]: [group2Lesson] },
      [GROUP_1, GROUP_2],
      (queryClient) => {
        queryClient.setQueryData(group1RuKey, [lesson1])
        queryClient.setQueryData(ownLessonsKey, [lesson1])
      }
    )

    expect(within(timetable()).getByText("Linear Algebra")).toBeInTheDocument()
    await waitFor(() => {
      expect(scheduleGetCalls(GROUP_1.id)).toHaveLength(1)
    })
    expect(client.getQueryData(group1EnKey)).toBeUndefined()

    confirmDelete(lesson1.id)
    await waitFor(() => {
      expect(apiMock.delete).toHaveBeenCalledTimes(1)
    })
    expect(apiMock.delete).toHaveBeenCalledWith(`/schedule/${lesson1.id}`)

    selectGroup(GROUP_2.name)
    await waitFor(() => {
      expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    })

    await act(async () => {
      deleteLesson.resolve({})
    })

    await expectStatusMessage(enSchedule.snackbar.deleted)
    expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    expect(client.getQueryState(group2EnKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(group1RuKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(group1EnKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(true)
  })

  it("invalidates original group on edit save after switch during placeholder data", async () => {
    const loadGroup1En = deferred<{ data: Lesson[] }>()
    const saveEdit = deferred<unknown>()
    apiMock.patch.mockReturnValueOnce(saveEdit.promise)
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [GROUP_1, GROUP_2] })
      if (url === "/schedule/group-1") return loadGroup1En.promise
      if (url === "/schedule/group-2") return Promise.resolve({ data: [group2Lesson] })
      if (url === "/schedule/mine") return Promise.resolve({ data: [lesson1] })
      return Promise.resolve({ data: [] })
    })

    const group1RuKey = pageScheduleQueryOptions(GROUP_1.id, false, "ru").queryKey
    const group1EnKey = pageScheduleQueryOptions(GROUP_1.id, false, "en").queryKey
    const group2EnKey = pageScheduleQueryOptions(GROUP_2.id, false, "en").queryKey
    const ownLessonsKey = ownLessonsQueryOptions(TEACHER_ID, "en").queryKey
    const { client } = renderSchedule(
      { [GROUP_2.id]: [group2Lesson] },
      [GROUP_1, GROUP_2],
      (queryClient) => {
        queryClient.setQueryData(group1RuKey, [lesson1])
        queryClient.setQueryData(ownLessonsKey, [lesson1])
      }
    )

    expect(within(timetable()).getByText("Linear Algebra")).toBeInTheDocument()
    await waitFor(() => {
      expect(scheduleGetCalls(GROUP_1.id)).toHaveLength(1)
    })
    expect(client.getQueryData(group1EnKey)).toBeUndefined()

    editAndSubmitLesson(/Linear Algebra/, "Linear Algebra II")
    await waitFor(() => {
      expect(apiMock.patch).toHaveBeenCalledTimes(1)
    })

    selectGroup(GROUP_2.name)
    await waitFor(() => {
      expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    })

    await act(async () => {
      saveEdit.resolve({})
    })

    await expectStatusMessage(enSchedule.snackbar.updated)
    expect(within(timetable()).getByText("Databases")).toBeInTheDocument()
    expect(client.getQueryState(group2EnKey)?.isInvalidated).toBe(false)
    expect(client.getQueryState(group1RuKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(group1EnKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(true)
  })
})
