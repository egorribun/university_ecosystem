/**
 * A date picked in the mini-calendar, on the page with its real data hook, store,
 * settings panel and timetable: the pick holds for the week of that date only.
 */
import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import Schedule from "@/pages/Schedule"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { createSyncI18n } from "@/tests/helpers/lazyI18n"
import type { UserState } from "@/types/Auth"

const GROUP_ID = "picked-date-group"
const PREFERENCES_KEY = "schedule-ui-preferences"

const auth = vi.hoisted(() => ({
  value: {
    user: { id: "picked-date-user", role: "student", group_id: "picked-date-group" },
    loading: false,
  },
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth.value }))
vi.mock("@/contexts/AuthBootstrapContext", () => ({ useAuthBootstrapPending: () => false }))
vi.mock("@/api/client", () => ({ default: { get: vi.fn(), delete: vi.fn() } }))
vi.mock("@/hooks/useLessonNotes", () => ({ useLessonNotesMap: () => new Map() }))
vi.mock("@/hooks/useScheduleURLSync", () => ({ useScheduleURLSync: vi.fn() }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/components/schedule/ScheduleDialogs", () => ({ ScheduleDialogs: () => null }))
vi.mock("@/components/schedule/ScheduleHeader", () => ({
  ScheduleHeader: ({ onOpenSettings }: { onOpenSettings?: () => void }) => (
    <button type="button" onClick={onOpenSettings}>
      Open settings
    </button>
  ),
}))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const lesson = (weekday: string, parity: "odd" | "even", subject: string): Lesson => ({
  id: subject,
  group_id: GROUP_ID,
  weekday,
  parity,
  start_time: "09:00",
  end_time: "10:30",
  subject,
  teacher: "Teacher",
  room: "101",
  lesson_type: "lecture",
})

// 15–21 June 2026 is ISO week 25 (odd), 22–28 June is week 26 (even).
const LESSONS = [
  lesson("monday", "odd", "Odd Monday"),
  lesson("monday", "even", "Even Monday"),
  lesson("wednesday", "odd", "Odd Wednesday"),
  lesson("wednesday", "even", "Even Wednesday"),
]

function renderSchedule() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: GROUP_ID, name: "ZI-301" }])
  client.setQueryData(pageScheduleQueryOptions(GROUP_ID).queryKey, LESSONS)
  const i18n = createSyncI18n(
    { en: { schedule: enSchedule, common: enCommon } },
    { language: "en", ns: ["schedule", "common"], defaultNS: "common" }
  )
  return render(
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="UTC">
          <Schedule />
        </CampusTimezoneProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

const timetable = () => screen.getByRole("grid", { name: "Schedule" })

function expectShown(shown: string[]) {
  for (const { subject } of LESSONS) {
    const found = within(timetable()).queryByText(subject!)
    if (shown.includes(subject!)) expect(found, subject!).toBeInTheDocument()
    else expect(found, subject!).not.toBeInTheDocument()
  }
}

const hasColumn = (index: number) => document.getElementById(`sched-day-col-${index}`) !== null

const savedHiddenDays = () =>
  (JSON.parse(localStorage.getItem(PREFERENCES_KEY)!) as { state: { hiddenWeekdays: number[] } })
    .state.hiddenWeekdays

type User = ReturnType<typeof userEvent.setup>

const pick = (user: User, date: string) => user.click(screen.getByRole("button", { name: date }))

async function inSettings(user: User, steps: (panel: HTMLElement) => Promise<void>) {
  await user.click(screen.getByRole("button", { name: "Open settings" }))
  const panel = await screen.findByRole("dialog", { name: "Schedule settings" })
  await steps(panel)
  await user.click(within(panel).getByRole("button", { name: "Close" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
}

const press = (user: User, name: string) =>
  inSettings(user, (panel) => user.click(within(panel).getByRole("button", { name })))

describe("Schedule — a date picked in the mini-calendar", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday of an odd week.
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"))
    localStorage.clear()
    acceptBrowserSessionGeneration()
    useScheduleUIStore.getState().resetPreferences()
    useAuthStore.setState({ user: auth.value.user as UserState, loading: false })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    useAuthStore.setState({ user: null, loading: true })
    localStorage.clear()
  })

  it.each(["Week +1", "Go to current week"])(
    "shows this week's lessons again after “%s” brings the current week back",
    async (button) => {
      const user = userEvent.setup()
      renderSchedule()
      expectShown(["Odd Monday", "Odd Wednesday"])

      await pick(user, "June 24, 2026")
      expectShown(["Even Monday", "Even Wednesday"])

      await press(user, button)

      expect(useScheduleUIStore.getState().weekOffset).toBe(0)
      expectShown(["Odd Monday", "Odd Wednesday"])
    }
  )

  it("keeps the picked date's parity for its own week and not for the weeks after it", async () => {
    const user = userEvent.setup()
    renderSchedule()

    await pick(user, "June 24, 2026")
    await press(user, "Next week")
    // Week 27: the page is back to what it shows without a pick.
    expectShown(["Odd Monday", "Odd Wednesday"])
    expect(document.getElementById("sched-day-col-2")).not.toHaveAttribute("aria-selected")

    await press(user, "Previous week")
    expectShown(["Even Monday", "Even Wednesday"])
    expect(document.getElementById("sched-day-col-2")).toHaveAttribute("aria-selected", "true")
  })

  it("follows the next week's parity on an open page after today was picked", async () => {
    const user = userEvent.setup()
    renderSchedule()

    await pick(user, "June 15, 2026")
    expectShown(["Odd Monday", "Odd Wednesday"])

    vi.setSystemTime(new Date("2026-06-22T12:00:00Z"))
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })

    expectShown(["Even Monday", "Even Wednesday"])
  })

  it("lets a later choice in the settings replace the picked date's parity", async () => {
    const user = userEvent.setup()
    renderSchedule()

    await pick(user, "June 24, 2026")
    await press(user, "Odd week")
    expectShown(["Odd Monday", "Odd Wednesday"])

    // A choice made by hand stays for every week, as before.
    await press(user, "Even week")
    await press(user, "Go to current week")
    expectShown(["Even Monday", "Even Wednesday"])
  })

  it("shows a hidden weekday for the picked date and leaves the saved choice alone", async () => {
    const user = userEvent.setup()
    useScheduleUIStore.getState().setHiddenWeekdays([2])
    renderSchedule()
    expect(hasColumn(2)).toBe(false)

    await pick(user, "June 24, 2026")

    expect(hasColumn(2)).toBe(true)
    expectShown(["Even Monday", "Even Wednesday"])
    expect(useScheduleUIStore.getState().hiddenWeekdays).toEqual([2])
    expect(savedHiddenDays()).toEqual([2])

    await press(user, "Go to current week")

    expect(hasColumn(2)).toBe(false)
    expectShown(["Odd Monday"])
    expect(savedHiddenDays()).toEqual([2])
  })

  it("hides the picked day again when the person changes the hidden days", async () => {
    const user = userEvent.setup()
    useScheduleUIStore.getState().setHiddenWeekdays([2])
    renderSchedule()
    await pick(user, "June 24, 2026")
    expect(hasColumn(2)).toBe(true)

    await press(user, "Wednesday")
    expect(savedHiddenDays()).toEqual([])
    await press(user, "Wednesday")

    expect(savedHiddenDays()).toEqual([2])
    expect(hasColumn(2)).toBe(false)
  })
})
