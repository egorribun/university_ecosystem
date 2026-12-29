import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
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

const GROUP: ScheduleGroup = { id: "group-1", name: "CS-101" }
const TEACHER_ID = "teacher-1"
const nativeDatePrototype = Date.prototype

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  delete: vi.fn(),
}))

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
vi.mock("@/hooks/useScheduleURLSync", () => ({ useScheduleURLSync: vi.fn() }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

function makeLesson(overrides: Partial<Lesson> & Pick<Lesson, "id" | "subject">): Lesson {
  return {
    group_id: GROUP.id,
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    teacher: "Ada Lovelace",
    room: "101",
    lesson_type: "lecture",
    creator_id: TEACHER_ID,
    ...overrides,
  }
}

type ClockField = "getFullYear" | "getMonth" | "getDate" | "getDay" | "getHours" | "getMinutes"

function modelUtcBrowserClock(instant: Date) {
  const fields: Record<ClockField, number> = {
    getFullYear: instant.getUTCFullYear(),
    getMonth: instant.getUTCMonth(),
    getDate: instant.getUTCDate(),
    getDay: instant.getUTCDay(),
    getHours: instant.getUTCHours(),
    getMinutes: instant.getUTCMinutes(),
  }
  for (const field of Object.keys(fields) as ClockField[]) {
    const native = nativeDatePrototype[field]
    vi.spyOn(nativeDatePrototype, field).mockImplementation(function (this: Date) {
      return this.getTime() === instant.getTime() ? fields[field] : native.call(this)
    })
  }
}

let activeClient: QueryClient | null = null
let originalResizeObserver: typeof globalThis.ResizeObserver

function renderSchedule(lessons: Lesson[], timeZone = "UTC") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  activeClient = client
  client.setQueryData(scheduleGroupsQueryOptions().queryKey, [GROUP])
  client.setQueryData(pageScheduleQueryOptions(GROUP.id, false, "en").queryKey, lessons)
  const i18n = createSyncI18n(
    { en: { schedule: enSchedule, common: enCommon } },
    { language: "en", ns: ["schedule", "common"], defaultNS: "common" }
  )
  render(
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone={timeZone}>
          <Schedule />
        </CampusTimezoneProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
  return client
}

describe("Schedule contracts", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))
    originalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    apiMock.get.mockReset().mockImplementation(() => new Promise(() => undefined))
    apiMock.delete.mockReset()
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
    vi.restoreAllMocks()
    vi.useRealTimers()
    globalThis.ResizeObserver = originalResizeObserver
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    useScheduleUIStore.getState().resetPreferences()
    localStorage.clear()
  })

  it("restores a failed delete of the first lesson back to index 0", async () => {
    const first = makeLesson({ id: "lesson-1", subject: "Linear Algebra" })
    const second = makeLesson({ id: "lesson-2", weekday: "tuesday", subject: "Databases" })
    const deleteFirst = deferred<unknown>()
    apiMock.delete.mockReturnValueOnce(deleteFirst.promise)

    const client = renderSchedule([first, second])
    fireEvent.click(document.getElementById("delete-lesson-lesson-1")!)
    const confirmDialog = screen.getByRole("alertdialog", { name: enSchedule.confirm.deleteTitle })
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: enSchedule.confirm.deleteConfirm })
    )

    expect(
      client
        .getQueryData<Lesson[]>(pageScheduleQueryOptions(GROUP.id, false, "en").queryKey)
        ?.map((lesson) => lesson.id)
    ).toEqual(["lesson-2"])

    await act(async () => {
      deleteFirst.reject(new Error("delete failed"))
    })

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(enSchedule.snackbar.deleteError)
    )
    expect(
      client
        .getQueryData<Lesson[]>(pageScheduleQueryOptions(GROUP.id, false, "en").queryKey)
        ?.map((lesson) => lesson.id)
    ).toEqual(["lesson-1", "lesson-2"])
  })

  it("exports a hidden weekday revealed from the mini-calendar", async () => {
    const user = userEvent.setup()
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    const wednesdayLesson = makeLesson({
      id: "wed-only",
      weekday: "wednesday",
      subject: "Databases",
      start_time: "11:00",
      end_time: "12:30",
    })
    useScheduleUIStore.getState().toggleWeekday(2)
    renderSchedule([wednesdayLesson], "UTC")

    await user.click(screen.getByRole("button", { name: enSchedule.toolbar.settings }))
    let panel = await screen.findByRole("dialog", { name: enSchedule.settings.title })
    await user.click(within(panel).getByRole("button", { name: enSchedule.toolbar.export }))
    expect(screen.getByRole("menuitem", { name: enSchedule.export.googleCalendar })).toBeDisabled()
    await user.keyboard("{Escape}")
    await user.click(within(panel).getByRole("button", { name: enSchedule.buttons.close }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: "June 24, 2026" }))

    await user.click(screen.getByRole("button", { name: enSchedule.toolbar.settings }))
    panel = await screen.findByRole("dialog", { name: enSchedule.settings.title })
    await user.click(within(panel).getByRole("button", { name: enSchedule.toolbar.export }))
    const calendarItem = screen.getByRole("menuitem", {
      name: enSchedule.export.googleCalendar,
    })
    expect(calendarItem).toBeEnabled()
    await user.click(calendarItem)

    expect(openSpy).toHaveBeenCalledOnce()
    const exported = new URL(String(openSpy.mock.calls[0]?.[0]))
    expect(exported.searchParams.get("text")).toContain("Databases")
    expect(exported.searchParams.get("dates")).toBe("20260624T110000/20260624T123000")
  })

  it("anchors mini-calendar weekOffset and selected column to campus today", async () => {
    const user = userEvent.setup()
    // Sunday Oct 18 in UTC, Monday Oct 19 in Europe/Moscow.
    const instant = new Date("2026-10-18T21:30:00.000Z")
    vi.setSystemTime(instant)
    modelUtcBrowserClock(instant)

    renderSchedule([], "Europe/Moscow")

    await user.click(screen.getByRole("button", { name: "October 19, 2026" }))

    expect(useScheduleUIStore.getState().weekOffset).toBe(0)
    expect(document.getElementById("sched-day-col-0")).toHaveAttribute("aria-selected", "true")
  })

  it("shows the no-schedule message when a group is selected and has no lessons", () => {
    renderSchedule([], "UTC")

    expect(screen.getByText(enSchedule.empty.noSchedule)).toBeInTheDocument()
    expect(screen.queryByText(enSchedule.empty.selectGroup)).not.toBeInTheDocument()
  })
})
