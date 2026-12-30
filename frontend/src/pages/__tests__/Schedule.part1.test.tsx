import type { ReactNode } from "react"
import { useSyncExternalStore } from "react"
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import type { i18n as I18nInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"

import type {
  Lesson,
  LessonTypeConfig,
  ScheduleGroup,
  WeekdayConfig,
} from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import Schedule from "@/pages/Schedule"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { createTestQueryClient, renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"
import type { User } from "@/types/User"

interface ScheduleFixtureState {
  authUser: User | null
  authLoading: boolean
  scheduleUser: User | null
  groups: ScheduleGroup[]
  selectedGroup: string | null
  isOwnGroupSelected: boolean
  currentParity: "odd" | "even" | null
  schedule: Lesson[]
  rawSchedule: Lesson[]
  isLoading: boolean
  isIdentityUnconfirmed: boolean
  isPrivateIdentityUnavailable: boolean
  error: Error | null
  weekdayConfigs: WeekdayConfig[]
  weekdayBackend: string[]
  weekdayLabels: string[]
  weekdayShort: string[]
  lessonTypeConfigs: LessonTypeConfig[]
  lessonTypeOptions: { value: string; label: string }[]
  lessonTypeLabels: Map<string, string>
  todayIdx: number
  hasToday: boolean
  nowTick: Date
  todayLessons: Lesson[]
  currentLesson: Lesson | null
  nextLesson: Lesson | null
  conflictedIds: Set<string>
  currentProgress: number
  online: boolean
  mobile: boolean
  reducedMotion: boolean
  isolateTranslations: boolean
}

const DEFAULT_USER: User = {
  ...testUser,
  id: "019961d3-cc00-7000-8000-000000000001",
  role: "student",
  group_id: "group-1",
}

const MONDAY_LESSON: Lesson = {
  id: "lesson-mon-1",
  weekday: "Monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Linear Algebra",
  teacher: "Ada Lovelace",
  room: "101",
  lesson_type: "lecture",
  group_id: "group-1",
  creator_id: null,
}

const TUESDAY_LESSON: Lesson = {
  id: "lesson-tue-1",
  weekday: "Tuesday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Discrete Math",
  teacher: "Grace Hopper",
  room: "202",
  lesson_type: "lecture",
  group_id: "group-1",
  creator_id: null,
}

const DEFAULT_WEEKDAY_CONFIGS: WeekdayConfig[] = [
  { id: "mon", backend: ["Monday"], long: "Monday", short: "Mon" },
  { id: "tue", backend: ["Tuesday"], long: "Tuesday", short: "Tue" },
]

const DEFAULT_LESSON_TYPE_CONFIGS: LessonTypeConfig[] = [
  { id: "lecture", backend: ["lecture"], label: "Lecture", color: "var(--badge-lec)" },
]

function createDefaultState(): ScheduleFixtureState {
  return {
    authUser: DEFAULT_USER,
    authLoading: false,
    scheduleUser: DEFAULT_USER,
    groups: [
      { id: "group-1", name: "CS-101" },
      { id: "group-2", name: "CS-102" },
    ],
    selectedGroup: "group-1",
    isOwnGroupSelected: true,
    currentParity: "odd",
    schedule: [MONDAY_LESSON],
    rawSchedule: [MONDAY_LESSON],
    isLoading: false,
    isIdentityUnconfirmed: false,
    isPrivateIdentityUnavailable: false,
    error: null,
    weekdayConfigs: DEFAULT_WEEKDAY_CONFIGS,
    weekdayBackend: ["Monday", "Tuesday"],
    weekdayLabels: ["Monday", "Tuesday"],
    weekdayShort: ["Mon", "Tue"],
    lessonTypeConfigs: DEFAULT_LESSON_TYPE_CONFIGS,
    lessonTypeOptions: [{ value: "lecture", label: "Lecture" }],
    lessonTypeLabels: new Map([["lecture", "Lecture"]]),
    todayIdx: 0,
    hasToday: false,
    nowTick: new Date("2026-10-19T08:00:00.000Z"),
    todayLessons: [],
    currentLesson: null,
    nextLesson: null,
    conflictedIds: new Set<string>(),
    currentProgress: 0,
    online: true,
    mobile: false,
    reducedMotion: true,
    isolateTranslations: false,
  }
}

const fixture = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const actions = {
    setSelectedGroup: vi.fn(),
    setCurrentParity: vi.fn(),
    refresh: vi.fn(),
    applyScheduleUpdate: vi.fn(),
    lessonDaysForMonth: () => new Set<number>(),
    getDayLabel: (value: string) => value,
    getLessonTypeColor: () => "var(--badge-lec)",
    toBackendLessonType: (value?: string | null) => value ?? "lecture",
  }

  let snapshot: ScheduleFixtureState | null = null

  return {
    actions,
    getSnapshot(): ScheduleFixtureState {
      if (snapshot === null) {
        throw new Error("Schedule fixture state was not initialized")
      }
      return snapshot
    },
    setSnapshot(next: ScheduleFixtureState) {
      snapshot = next
      listeners.forEach((listener) => listener())
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
})

function useFixtureSnapshot(): ScheduleFixtureState {
  return useSyncExternalStore(fixture.subscribe, fixture.getSnapshot, fixture.getSnapshot)
}

function updateFixture(patch: Partial<ScheduleFixtureState>) {
  fixture.setSnapshot({
    ...fixture.getSnapshot(),
    ...patch,
  })
}

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => {
    const state = useFixtureSnapshot()
    return { user: state.authUser, loading: state.authLoading }
  },
  AuthProvider: ({ children }: { children: ReactNode }) => children,
}))

vi.mock("@/hooks/useScheduleData", () => ({
  useScheduleData: () => {
    const state = useFixtureSnapshot()
    return {
      user: state.scheduleUser,
      groups: state.groups,
      selectedGroup: state.selectedGroup,
      isOwnGroupSelected: state.isOwnGroupSelected,
      setSelectedGroup: fixture.actions.setSelectedGroup,
      currentParity: state.currentParity,
      setCurrentParity: fixture.actions.setCurrentParity,
      schedule: state.schedule,
      rawSchedule: state.rawSchedule,
      isLoading: state.isLoading,
      isIdentityUnconfirmed: state.isIdentityUnconfirmed,
      isPrivateIdentityUnavailable: state.isPrivateIdentityUnavailable,
      error: state.error,
      refresh: fixture.actions.refresh,
      applyScheduleUpdate: fixture.actions.applyScheduleUpdate,
      weekdayConfigs: state.weekdayConfigs,
      weekdayBackend: state.weekdayBackend,
      weekdayLabels: state.weekdayLabels,
      weekdayShort: state.weekdayShort,
      getDayLabel: fixture.actions.getDayLabel,
      lessonTypeConfigs: state.lessonTypeConfigs,
      lessonTypeOptions: state.lessonTypeOptions,
      lessonTypeLabels: state.lessonTypeLabels,
      defaultLessonType: "lecture",
      getLessonTypeColor: fixture.actions.getLessonTypeColor,
      toBackendLessonType: fixture.actions.toBackendLessonType,
      todayIdx: state.todayIdx,
      hasToday: state.hasToday,
      nowTick: state.nowTick,
      todayLessons: state.todayLessons,
      currentLesson: state.currentLesson,
      nextLesson: state.nextLesson,
      conflictedIds: state.conflictedIds,
      lessonDaysForMonth: fixture.actions.lessonDaysForMonth,
      timeLeftText: "",
      timeLeftShort: "",
      currentProgress: state.currentProgress,
    }
  },
}))

vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => useFixtureSnapshot().online,
}))

function useMockMediaQuery(query: string) {
  const state = useFixtureSnapshot()
  if (query.includes("prefers-reduced-motion")) return state.reducedMotion
  return state.mobile
}

vi.mock("@/hooks/useMediaQuery", () => ({
  default: useMockMediaQuery,
}))

vi.mock("@/hooks/useScrollToElement", () => ({
  useScrollToElement: vi.fn(),
}))

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/components/ui/SEO", () => ({
  SEO: () => null,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

type ScheduleHeaderModule = typeof import("@/components/schedule/ScheduleHeader")
type ScheduleDesktopTableModule = typeof import("@/components/schedule/ScheduleDesktopTable")
type ScheduleMobileViewModule = typeof import("@/components/schedule/ScheduleMobileView")
type ScheduleMiniCalendarModule = typeof import("@/components/schedule/ScheduleMiniCalendar")
type ScheduleDialogsModule = typeof import("@/components/schedule/ScheduleDialogs")
type ScheduleShortcutsOverlayModule =
  typeof import("@/components/schedule/ScheduleShortcutsOverlay")
type ScheduleSettingsPanelModule = typeof import("@/components/schedule/ScheduleSettingsPanel")

vi.mock("@/components/schedule/ScheduleHeader", async (importOriginal) => {
  const actual = await importOriginal<ScheduleHeaderModule>()
  return {
    ...actual,
    ScheduleHeader: (props: Parameters<typeof actual.ScheduleHeader>[0]) =>
      fixture.getSnapshot().isolateTranslations ? null : <actual.ScheduleHeader {...props} />,
  }
})

vi.mock("@/components/schedule/ScheduleDesktopTable", async (importOriginal) => {
  const actual = await importOriginal<ScheduleDesktopTableModule>()
  return {
    ...actual,
    ScheduleDesktopTable: (props: Parameters<typeof actual.ScheduleDesktopTable>[0]) =>
      fixture.getSnapshot().isolateTranslations ? null : <actual.ScheduleDesktopTable {...props} />,
  }
})

vi.mock("@/components/schedule/ScheduleMobileView", async (importOriginal) => {
  const actual = await importOriginal<ScheduleMobileViewModule>()
  return {
    ...actual,
    ScheduleMobileView: (props: Parameters<typeof actual.ScheduleMobileView>[0]) =>
      fixture.getSnapshot().isolateTranslations ? null : <actual.ScheduleMobileView {...props} />,
  }
})

vi.mock("@/components/schedule/ScheduleMiniCalendar", async (importOriginal) => {
  const actual = await importOriginal<ScheduleMiniCalendarModule>()
  return {
    ...actual,
    ScheduleMiniCalendar: (props: Parameters<typeof actual.ScheduleMiniCalendar>[0]) =>
      fixture.getSnapshot().isolateTranslations ? null : <actual.ScheduleMiniCalendar {...props} />,
  }
})

vi.mock("@/components/schedule/ScheduleDialogs", async (importOriginal) => {
  const actual = await importOriginal<ScheduleDialogsModule>()
  return {
    ...actual,
    ScheduleDialogs: (props: Parameters<typeof actual.ScheduleDialogs>[0]) =>
      fixture.getSnapshot().isolateTranslations ? null : <actual.ScheduleDialogs {...props} />,
  }
})

vi.mock("@/components/schedule/ScheduleShortcutsOverlay", async (importOriginal) => {
  const actual = await importOriginal<ScheduleShortcutsOverlayModule>()
  return {
    ...actual,
    ScheduleShortcutsOverlay: (props: Parameters<typeof actual.ScheduleShortcutsOverlay>[0]) =>
      fixture.getSnapshot().isolateTranslations ? null : (
        <actual.ScheduleShortcutsOverlay {...props} />
      ),
  }
})

vi.mock("@/components/schedule/ScheduleSettingsPanel", async (importOriginal) => {
  const actual = await importOriginal<ScheduleSettingsPanelModule>()
  return {
    ...actual,
    ScheduleSettingsPanel: (props: Parameters<typeof actual.ScheduleSettingsPanel>[0]) =>
      fixture.getSnapshot().isolateTranslations ? null : (
        <actual.ScheduleSettingsPanel {...props} />
      ),
  }
})

interface RenderScheduleOptions {
  initialPath?: string
  timeZone?: string | null
  i18nInstance?: I18nInstance
}

async function renderSchedule(options: RenderScheduleOptions = {}) {
  const { initialPath = "/schedule", timeZone = "UTC", i18nInstance } = options
  const queryClient = createTestQueryClient()
  const Page = () => {
    const content =
      timeZone === null ? (
        <Schedule />
      ) : (
        <CampusTimezoneProvider timeZone={timeZone}>
          <Schedule />
        </CampusTimezoneProvider>
      )
    return i18nInstance ? <I18nextProvider i18n={i18nInstance}>{content}</I18nextProvider> : content
  }

  return renderWithRouter({
    ui: Page,
    path: "/schedule",
    initialPath,
    queryClient,
    authProvider: false,
  })
}

function openGoogleCalendarMenuItem() {
  fireEvent.click(screen.getByRole("button", { name: "Settings" }))
  const dialog = screen.getByRole("dialog", { name: "Schedule settings" })
  fireEvent.click(within(dialog).getByRole("button", { name: "Export" }))
  return screen.getByRole("menuitem", { name: /Google Calendar/i })
}

describe("Schedule page orchestration and filtering", () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem("ue:language", "en")
    acceptBrowserSessionGeneration()
    invalidateSessionEpoch()
    useAuthStore.setState({ user: DEFAULT_USER, loading: false })
    useScheduleUIStore.setState({
      weekOffset: 0,
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
    })
    fixture.setSnapshot(createDefaultState())
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useAuthStore.setState({ user: null, loading: true })
    useScheduleUIStore.setState({
      weekOffset: 0,
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
    })
  })

  it("loads the schedule and common translation namespaces on demand", async () => {
    updateFixture({
      isolateTranslations: true,
      isLoading: false,
      isIdentityUnconfirmed: true,
      currentParity: "odd",
    })

    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        schedule: enSchedule,
        common: enCommon,
      },
      {
        ...SUSPENDING_LAZY_I18N,
        failedNamespaces,
        defaultNS: "translation",
        suspense: false,
        loading: "sync",
      }
    )

    await renderSchedule({ i18nInstance: lazyI18n })

    expect(screen.getByRole("region", { name: "Schedule" })).toBeInTheDocument()
    expect(screen.getByText("Loading…")).toHaveAttribute("role", "status")
    expect(screen.getByText("This week. Odd week")).toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  it("synchronizes the week offset between the route search query and the schedule store", async () => {
    const { router } = await renderSchedule({ initialPath: "/schedule?w=2" })

    expect(useScheduleUIStore.getState().weekOffset).toBe(2)
    expect(screen.getByText("Week +2. Odd week")).toBeInTheDocument()

    act(() => {
      useScheduleUIStore.getState().nextWeek()
    })

    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({ w: 3 })
    })
    expect(screen.getByText("Week +3. Odd week")).toBeInTheDocument()
  })

  it("announces day completion in mobile view when all of today's lessons have finished", async () => {
    updateFixture({
      mobile: true,
      hasToday: true,
      todayIdx: 0,
      schedule: [MONDAY_LESSON],
      rawSchedule: [MONDAY_LESSON],
      todayLessons: [MONDAY_LESSON],
      currentLesson: null,
      nextLesson: null,
    })

    await renderSchedule()

    const panel = screen.getByRole("tabpanel")
    expect(within(panel).getByRole("status")).toHaveTextContent("Great day! All lessons complete")
  })

  it("does not announce day completion in mobile view while a lesson is currently in progress", async () => {
    updateFixture({
      mobile: true,
      hasToday: true,
      todayIdx: 0,
      schedule: [MONDAY_LESSON],
      rawSchedule: [MONDAY_LESSON],
      todayLessons: [MONDAY_LESSON],
      currentLesson: MONDAY_LESSON,
      nextLesson: null,
    })

    await renderSchedule()

    const panel = screen.getByRole("tabpanel")
    expect(within(panel).queryByText("Great day! All lessons complete")).not.toBeInTheDocument()
  })

  it("does not announce day completion in mobile view while another lesson is still upcoming today", async () => {
    updateFixture({
      mobile: true,
      hasToday: true,
      todayIdx: 0,
      schedule: [MONDAY_LESSON],
      rawSchedule: [MONDAY_LESSON],
      todayLessons: [MONDAY_LESSON],
      currentLesson: null,
      nextLesson: MONDAY_LESSON,
    })

    await renderSchedule()

    const panel = screen.getByRole("tabpanel")
    expect(within(panel).queryByText("Great day! All lessons complete")).not.toBeInTheDocument()
  })

  it("suppresses open scoped dialogs when identity becomes unconfirmed without a group change", async () => {
    await renderSchedule()

    fireEvent.click(screen.getByRole("button", { name: /Linear Algebra/i }))
    expect(screen.getByRole("dialog", { name: "Linear Algebra" })).toBeInTheDocument()

    act(() => {
      updateFixture({
        isIdentityUnconfirmed: true,
        isPrivateIdentityUnavailable: false,
      })
    })

    expect(screen.queryByRole("dialog", { name: "Linear Algebra" })).not.toBeInTheDocument()
  })

  it("suppresses open scoped dialogs when private identity becomes unavailable without a group change", async () => {
    await renderSchedule()

    fireEvent.click(screen.getByRole("button", { name: /Linear Algebra/i }))
    expect(screen.getByRole("dialog", { name: "Linear Algebra" })).toBeInTheDocument()

    act(() => {
      updateFixture({
        isIdentityUnconfirmed: false,
        isPrivateIdentityUnavailable: true,
      })
    })

    expect(screen.queryByRole("dialog", { name: "Linear Algebra" })).not.toBeInTheDocument()
  })

  it("closes an open lesson details dialog when the selected group changes", async () => {
    const groupTwoLesson: Lesson = {
      ...MONDAY_LESSON,
      id: "lesson-group-2",
      group_id: "group-2",
      subject: "Operating Systems",
    }

    await renderSchedule()

    fireEvent.click(screen.getByRole("button", { name: /Linear Algebra/i }))
    expect(screen.getByRole("dialog", { name: "Linear Algebra" })).toBeInTheDocument()

    act(() => {
      updateFixture({
        selectedGroup: "group-2",
        schedule: [groupTwoLesson],
        rawSchedule: [groupTwoLesson],
      })
    })

    expect(screen.getByText("Operating Systems")).toBeInTheDocument()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("uses local hours plus minutes to hide past lessons when campus timezone is unavailable", async () => {
    useScheduleUIStore.setState({ showPastLessons: false })
    const endedLesson: Lesson = {
      ...MONDAY_LESSON,
      id: "lesson-ended",
      start_time: "08:30",
      end_time: "10:00",
      subject: "Finished Physics",
    }
    const upcomingLesson: Lesson = {
      ...MONDAY_LESSON,
      id: "lesson-upcoming",
      start_time: "11:00",
      end_time: "12:30",
      subject: "Upcoming Calculus",
    }
    updateFixture({
      hasToday: true,
      todayIdx: 0,
      nowTick: new Date(2026, 2, 25, 10, 30, 0),
      schedule: [endedLesson, upcomingLesson],
      rawSchedule: [endedLesson, upcomingLesson],
      todayLessons: [endedLesson, upcomingLesson],
    })

    await renderSchedule({ timeZone: null })

    expect(screen.queryByText("Finished Physics")).not.toBeInTheDocument()
    expect(screen.getByText("Upcoming Calculus")).toBeInTheDocument()
  })

  it("keeps past lessons visible today when showPastLessons is enabled", async () => {
    useScheduleUIStore.setState({ showPastLessons: true })
    const pastLesson: Lesson = {
      ...MONDAY_LESSON,
      id: "lesson-past-visible",
      start_time: "08:00",
      end_time: "09:30",
      subject: "Morning Algebra",
    }
    updateFixture({
      hasToday: true,
      todayIdx: 0,
      nowTick: new Date("2026-10-19T12:00:00.000Z"),
      schedule: [pastLesson],
      rawSchedule: [pastLesson],
      todayLessons: [pastLesson],
    })

    await renderSchedule({ timeZone: "UTC" })

    expect(screen.getByText("Morning Algebra")).toBeInTheDocument()
  })

  it("preserves lessons on other weekdays when hiding past lessons for today", async () => {
    useScheduleUIStore.setState({ showPastLessons: false })
    const pastMondayLesson: Lesson = {
      ...MONDAY_LESSON,
      id: "lesson-past-mon",
      start_time: "08:00",
      end_time: "09:30",
      subject: "Past Monday Class",
    }
    const earlyTuesdayLesson: Lesson = {
      ...TUESDAY_LESSON,
      id: "lesson-early-tue",
      start_time: "08:00",
      end_time: "09:30",
      subject: "Early Tuesday Class",
    }
    updateFixture({
      hasToday: true,
      todayIdx: 0,
      nowTick: new Date("2026-10-19T14:00:00.000Z"),
      schedule: [pastMondayLesson, earlyTuesdayLesson],
      rawSchedule: [pastMondayLesson, earlyTuesdayLesson],
      todayLessons: [pastMondayLesson],
    })

    await renderSchedule({ timeZone: "UTC" })

    expect(screen.queryByText("Past Monday Class")).not.toBeInTheDocument()
    expect(screen.getByText("Early Tuesday Class")).toBeInTheDocument()
  })

  it("keeps today's lessons whose end time cannot be parsed when hiding past lessons", async () => {
    useScheduleUIStore.setState({ showPastLessons: false })
    const malformedLesson: Lesson = {
      ...MONDAY_LESSON,
      id: "lesson-unparsed",
      start_time: "08:00",
      end_time: "not-a-time",
      subject: "Unparsed Lab",
    }
    updateFixture({
      hasToday: true,
      todayIdx: 0,
      nowTick: new Date("2026-10-19T14:00:00.000Z"),
      schedule: [malformedLesson],
      rawSchedule: [malformedLesson],
      todayLessons: [malformedLesson],
    })

    await renderSchedule({ timeZone: "UTC" })

    expect(screen.getByText("Unparsed Lab")).toBeInTheDocument()
  })

  it("hides a lesson whose end time equals the exact current minute when hiding past lessons", async () => {
    useScheduleUIStore.setState({ showPastLessons: false })
    const boundaryLesson: Lesson = {
      ...MONDAY_LESSON,
      id: "lesson-exact-end",
      start_time: "09:00",
      end_time: "10:30",
      subject: "Boundary Seminar",
    }
    const stillActiveLesson: Lesson = {
      ...MONDAY_LESSON,
      id: "lesson-one-min-left",
      start_time: "09:00",
      end_time: "10:31",
      subject: "Active Workshop",
    }
    updateFixture({
      hasToday: true,
      todayIdx: 0,
      nowTick: new Date("2026-10-19T10:30:00.000Z"),
      schedule: [boundaryLesson, stillActiveLesson],
      rawSchedule: [boundaryLesson, stillActiveLesson],
      todayLessons: [boundaryLesson, stillActiveLesson],
    })

    await renderSchedule({ timeZone: "UTC" })

    expect(screen.queryByText("Boundary Seminar")).not.toBeInTheDocument()
    expect(screen.getByText("Active Workshop")).toBeInTheDocument()
  })

  it("disables Google Calendar export with the unavailable reason while the schedule is loading", async () => {
    updateFixture({
      isLoading: true,
      error: null,
      schedule: [MONDAY_LESSON],
      rawSchedule: [MONDAY_LESSON],
    })

    await renderSchedule({ timeZone: "UTC" })
    const calendarItem = openGoogleCalendarMenuItem()
    const unavailableReason =
      "Calendar export is unavailable. Check the selected group, week, schedule and campus time zone."

    expect(calendarItem).toBeDisabled()
    expect(calendarItem).toHaveAttribute("title", unavailableReason)
    expect(calendarItem).toHaveAccessibleDescription(unavailableReason)

    act(() => {
      updateFixture({ isLoading: false })
    })

    expect(calendarItem).toBeEnabled()
  })

  it("disables Google Calendar export with the unavailable reason when a schedule load error is present", async () => {
    updateFixture({
      isLoading: false,
      error: new Error("Network failure"),
      schedule: [MONDAY_LESSON],
      rawSchedule: [MONDAY_LESSON],
    })

    await renderSchedule({ timeZone: "UTC" })
    const calendarItem = openGoogleCalendarMenuItem()
    const unavailableReason =
      "Calendar export is unavailable. Check the selected group, week, schedule and campus time zone."

    expect(calendarItem).toBeDisabled()
    expect(calendarItem).toHaveAttribute("title", unavailableReason)
    expect(calendarItem).toHaveAccessibleDescription(unavailableReason)

    act(() => {
      updateFixture({ error: null })
    })

    expect(calendarItem).toBeEnabled()
  })

  it("explains when no displayed lesson is available for Google Calendar export", async () => {
    updateFixture({
      isLoading: false,
      error: null,
      schedule: [],
      rawSchedule: [],
    })

    await renderSchedule({ timeZone: "UTC" })
    const calendarItem = openGoogleCalendarMenuItem()
    const emptyReason = "No displayed lesson occurs in the selected week with the current filters."

    expect(calendarItem).toBeDisabled()
    expect(calendarItem).toHaveAttribute("title", emptyReason)
    expect(calendarItem).toHaveAccessibleDescription(emptyReason)
  })

  it("opens the updated lesson on Enter after hidden weekdays change the visible grid", async () => {
    updateFixture({
      schedule: [MONDAY_LESSON, TUESDAY_LESSON],
      rawSchedule: [MONDAY_LESSON, TUESDAY_LESSON],
    })

    await renderSchedule()

    act(() => {
      useScheduleUIStore.getState().toggleWeekday(0)
    })

    fireEvent.keyDown(document.body, { key: "Enter" })

    expect(screen.getByRole("dialog", { name: "Discrete Math" })).toBeInTheDocument()
  })

  it("ignores the today keyboard jump when today is not part of the schedule", async () => {
    updateFixture({
      hasToday: false,
      todayIdx: -1,
      schedule: [MONDAY_LESSON, TUESDAY_LESSON],
      rawSchedule: [MONDAY_LESSON, TUESDAY_LESSON],
    })

    await renderSchedule()

    fireEvent.keyDown(document.body, { key: "t" })
    fireEvent.keyDown(document.body, { key: "Enter" })

    expect(screen.getByRole("dialog", { name: "Linear Algebra" })).toBeInTheDocument()
  })

  it("enables desktop keyboard shortcuts when no overlays are open and ignores them once shortcuts open", async () => {
    await renderSchedule()

    fireEvent.keyDown(document.body, { key: "?" })
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: "?" })
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: "Enter" })
    expect(screen.queryByRole("dialog", { name: "Linear Algebra" })).not.toBeInTheDocument()
  })

  it("disables keyboard shortcuts while scoped actions are suppressed", async () => {
    updateFixture({
      isIdentityUnconfirmed: true,
    })

    await renderSchedule()

    fireEvent.keyDown(document.body, { key: "?" })
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).not.toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: "Enter" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("disables desktop keyboard shortcuts on mobile viewports", async () => {
    updateFixture({
      mobile: true,
    })

    await renderSchedule()

    fireEvent.keyDown(document.body, { key: "?" })
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).not.toBeInTheDocument()
  })

  it("hides the empty-day summary when campus timezone is unavailable", async () => {
    updateFixture({
      schedule: [MONDAY_LESSON],
      rawSchedule: [MONDAY_LESSON],
      todayLessons: [],
      currentLesson: null,
      nextLesson: null,
      hasToday: false,
    })

    await renderSchedule({ timeZone: null })

    expect(screen.queryByText(enSchedule.summary.noMoreToday)).not.toBeInTheDocument()
    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
  })

  it("hides the empty-day summary while the schedule is loading", async () => {
    updateFixture({
      isLoading: true,
      schedule: [],
      rawSchedule: [],
      todayLessons: [],
      currentLesson: null,
      nextLesson: null,
    })

    await renderSchedule()

    expect(screen.queryByText(enSchedule.summary.noMoreToday)).not.toBeInTheDocument()
  })

  it("hides the empty-day summary when offline with no cached schedule", async () => {
    updateFixture({
      online: false,
      error: null,
      schedule: [],
      rawSchedule: [],
      todayLessons: [],
      currentLesson: null,
      nextLesson: null,
    })

    await renderSchedule()

    expect(screen.queryByText(enSchedule.summary.noMoreToday)).not.toBeInTheDocument()
    expect(screen.queryByText(enSchedule.table.noLessons)).not.toBeInTheDocument()
    expect(
      screen.getByRole("heading", {
        name: /This section is unavailable offline|offlineFallback\.title/,
      })
    ).toBeInTheDocument()
  })

  it("clears keyboard cell selection when a weekday is hidden before Delete or Edit", async () => {
    const teacher: User = { ...DEFAULT_USER, role: "teacher" }
    const mondayLesson: Lesson = { ...MONDAY_LESSON, creator_id: teacher.id }
    const tuesdayLesson: Lesson = { ...TUESDAY_LESSON, creator_id: teacher.id }
    updateFixture({
      authUser: teacher,
      scheduleUser: teacher,
      schedule: [mondayLesson, tuesdayLesson],
      rawSchedule: [mondayLesson, tuesdayLesson],
    })

    await renderSchedule()

    fireEvent.keyDown(document.body, { key: "ArrowDown" })
    act(() => {
      useScheduleUIStore.getState().toggleWeekday(0)
    })

    fireEvent.keyDown(document.body, { key: "Delete" })
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: "e" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("clears keyboard cell selection when the selected group changes before Delete", async () => {
    const teacher: User = { ...DEFAULT_USER, role: "teacher" }
    const mondayLesson: Lesson = { ...MONDAY_LESSON, creator_id: teacher.id }
    const nextGroupLesson: Lesson = {
      ...TUESDAY_LESSON,
      id: "lesson-group-2",
      weekday: "Monday",
      group_id: "group-2",
      creator_id: teacher.id,
    }
    updateFixture({
      authUser: teacher,
      scheduleUser: teacher,
      schedule: [mondayLesson],
      rawSchedule: [mondayLesson],
    })

    await renderSchedule()

    fireEvent.keyDown(document.body, { key: "ArrowDown" })
    act(() => {
      updateFixture({
        selectedGroup: "group-2",
        schedule: [nextGroupLesson],
        rawSchedule: [nextGroupLesson],
      })
    })
    expect(document.getElementById("sched-cell-0-0")).toHaveTextContent("Discrete Math")

    fireEvent.keyDown(document.body, { key: "Delete" })
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("hides the empty-day summary while identity is unconfirmed", async () => {
    updateFixture({
      isIdentityUnconfirmed: true,
      isLoading: false,
      online: true,
      error: null,
      schedule: [],
      rawSchedule: [],
      todayLessons: [],
      currentLesson: null,
      nextLesson: null,
    })

    await renderSchedule()

    expect(screen.queryByText(enSchedule.summary.noMoreToday)).not.toBeInTheDocument()
  })

  it("hides the empty-day summary when no group is selected", async () => {
    const teacher: User = { ...DEFAULT_USER, role: "teacher", group_id: null }
    updateFixture({
      authUser: teacher,
      scheduleUser: teacher,
      selectedGroup: null,
      isOwnGroupSelected: false,
      isLoading: false,
      online: true,
      error: null,
      schedule: [],
      rawSchedule: [],
      todayLessons: [],
      currentLesson: null,
      nextLesson: null,
    })

    await renderSchedule()

    expect(screen.getByText(enSchedule.empty.selectGroup)).toBeInTheDocument()
    expect(screen.queryByText(enSchedule.summary.noMoreToday)).not.toBeInTheDocument()
  })
})
