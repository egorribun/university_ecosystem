import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import {
  useEffect,
  useReducer,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import Schedule from "@/pages/Schedule"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { AuthBootstrapContext } from "@/contexts/AuthBootstrapContext"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { useScheduleURLSync } from "@/hooks/useScheduleURLSync"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import type { UserState } from "@/types/Auth"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { useSchedulePage } from "@/contexts/SchedulePageContext"
import type { useScheduleData } from "@/hooks/useScheduleData"

type ScheduleData = ReturnType<typeof useScheduleData>

const {
  apiMocks,
  authState,
  scheduleState,
  uiState,
  urlState,
  pageState,
  mediaState,
  keyboardState,
  settingsPanelState,
  motionState,
  scrollToElement,
  baseLesson,
} = vi.hoisted(() => {
  const lesson: Lesson = {
    id: "lesson-42",
    weekday: "Monday",
    parity: "odd",
    start_time: "08:00",
    end_time: "09:30",
    subject: "Linear Algebra",
    teacher: "Ada Lovelace",
    room: "101",
    lesson_type: "lecture",
    group_id: "group-1",
    creator_id: null,
  }

  return {
    apiMocks: {
      delete: vi.fn(),
    },
    authState: {
      user: { role: "student" } as { role: string; id?: string } | null,
      loading: false,
      bootstrapPending: false,
    },
    // Typed by the hook itself: a field the page starts to read is missing here
    // only until the compiler says so.
    scheduleState: {
      isLoading: false,
      isIdentityUnconfirmed: false,
      isPrivateIdentityUnavailable: false,
      error: null,
      groups: [],
      selectedGroup: null,
      setSelectedGroup: vi.fn(),
      isOwnGroupSelected: false,
      isOwnScheduleSettled: false,
      isScheduleSettled: false,
      schedule: [lesson],
      rawSchedule: [lesson],
      weekdayConfigs: [],
      weekdayBackend: ["Monday"],
      weekdayLabels: ["Monday"],
      weekdayShort: ["Mon"],
      lessonTypeConfigs: [],
      lessonTypeOptions: [],
      lessonTypeLabels: new Map([["lecture", "Lecture"]]),
      defaultLessonType: "lecture",
      toBackendLessonType: (value) => value ?? "lecture",
      toLessonTypeId: (value) => value ?? "",
      hasToday: false,
      todayIdx: 0,
      conflictedIds: new Set<string>(),
      user: { role: "student" } as ScheduleData["user"],
      refresh: vi.fn(),
      getDayLabel: (value) => value,
      getLessonTypeColor: () => "#3366ff",
      applyScheduleUpdate: vi.fn(),
      captureScheduleReceipt: vi.fn(),
      currentLesson: null,
      nextLesson: null,
      nowTick: new Date("2024-03-25T08:00:00.000Z"),
      lessonDaysForMonth: (month) => new Set<number>(month.getMonth() === 8 ? [7] : [1]),
      todayLessons: [],
      timeLeftText: "",
      timeLeftShort: "",
      currentProgress: 0,
      currentParity: "odd",
      setCurrentParity: vi.fn(),
      showDateParity: vi.fn(),
    } as ScheduleData,
    uiState: {
      weekOffset: 0,
      showPastLessons: true,
      hiddenWeekdays: [] as number[],
      resetPreferences: vi.fn(),
      setWeekOffset: vi.fn(),
      toggleWeekday: vi.fn(),
    },
    urlState: {
      params: {} as { w?: number; lesson?: string; group?: string },
      setParam: vi.fn(),
      // Applies the change, as the address bar would.
      setParams: vi.fn((changes: object) => {
        urlState.params = { ...urlState.params, ...changes }
      }),
    },
    pageState: {
      activeDialog: null,
      dialogSessionId: 0,
      isDialogSessionCurrent: () => true,
      selectedLesson: null,
      snackbarMessage: null,
      snackbarSeverity: "success",
      showSnackbar: vi.fn(),
      hideSnackbar: vi.fn(),
      openDialog: vi.fn(),
      closeDialog: vi.fn(),
      addDay: null,
      setAddDay: vi.fn(),
    } as ReturnType<typeof useSchedulePage>,
    mediaState: {
      mobile: false,
      reduced: false,
      online: true,
    },
    keyboardState: {
      options: null as any,
    },
    settingsPanelState: {
      props: null as {
        googleCalendarUrl: string | null
        googleCalendarDisabledReason?: string
      } | null,
    },
    motionState: { real: false },
    scrollToElement: vi.fn(),
    baseLesson: lesson,
  }
})

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => authState,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
}))

vi.mock("@/api/client", () => ({
  __esModule: true,
  default: {
    delete: apiMocks.delete,
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    interceptors: { response: { use: vi.fn() }, request: { use: vi.fn() } },
  },
}))

vi.mock("@/hooks/useScheduleData", () => ({
  useScheduleData: () => scheduleState,
}))

vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => mediaState.online,
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    if (query.includes("prefers-reduced-motion")) return mediaState.reduced
    return mediaState.mobile
  },
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({
    params: urlState.params,
    setParam: urlState.setParam,
    setParams: urlState.setParams,
  }),
}))

// The real hook runs; the spy only shows what the page hands to it.
vi.mock("@/hooks/useScheduleURLSync", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/useScheduleURLSync")>(
    "@/hooks/useScheduleURLSync"
  )
  return { useScheduleURLSync: vi.fn(actual.useScheduleURLSync) }
})

vi.mock("@/hooks/useScheduleKeyboardNav", () => ({
  useScheduleKeyboardNav: (options: unknown) => {
    keyboardState.options = options
    return {
      activeCell: null,
      setActiveCell: vi.fn(),
      gridRef: { current: null },
      clearSelection: vi.fn(),
    }
  },
}))

vi.mock("@/stores/scheduleUIStore", () => ({
  useWeekOffset: () => uiState.weekOffset,
  useScheduleDisplayPreferences: () => ({ showPastLessons: uiState.showPastLessons }),
  useScheduleUIActions: () => ({
    resetPreferences: uiState.resetPreferences,
    setWeekOffset: uiState.setWeekOffset,
    toggleWeekday: uiState.toggleWeekday,
  }),
  useHiddenWeekdays: () => uiState.hiddenWeekdays,
  useScheduleUIStore: (
    select: (state: { weekOffset: number; setWeekOffset: (offset: number) => void }) => unknown
  ) => select({ weekOffset: uiState.weekOffset, setWeekOffset: uiState.setWeekOffset }),
}))

vi.mock("@/contexts/SchedulePageContext", () => ({
  SchedulePageProvider: ({ children }: { children: ReactNode }) => children,
  useSchedulePage: () => pageState,
}))

vi.mock("@/hooks/useScrollToElement", () => ({
  useScrollToElement: scrollToElement,
}))

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => (
    <div data-testid="page-layout">{children}</div>
  ),
}))

vi.mock("@/components/motion/PageFadeIn", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/motion/FadeSection", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/ui/SEO", () => ({
  SEO: () => null,
}))

vi.mock("@/components/ui/SkeletonMorph", () => ({
  SkeletonMorph: ({
    loaded,
    skeleton,
    children,
  }: {
    loaded: boolean
    skeleton: ReactNode
    children: ReactNode
  }) => (loaded ? <>{children}</> : <>{skeleton}</>),
}))

vi.mock("@/components/schedule/ScheduleSkeleton", () => ({
  ScheduleSkeleton: () => <div data-testid="schedule-skeleton" />,
}))

vi.mock("@/components/schedule/ScheduleHeader", () => ({
  ScheduleHeader: ({ onOpenSettings }: { onOpenSettings?: () => void }) =>
    onOpenSettings ? (
      <button type="button" onClick={onOpenSettings}>
        Open settings
      </button>
    ) : null,
}))

vi.mock("@/components/schedule/ScheduleDesktopTable", () => ({
  ScheduleDesktopTable: ({
    schedule,
    onDeleteLesson,
    getLessonTypeLabel,
    todayComplete,
  }: {
    schedule: Array<{ id: string }>
    onDeleteLesson: (id: string) => void
    getLessonTypeLabel: (value?: string | null) => string
    todayComplete?: boolean
  }) => (
    <div data-testid="desktop-view" data-today-complete={String(todayComplete)}>
      <span data-testid="visible-lesson-ids">{schedule.map((lesson) => lesson.id).join(",")}</span>
      <span data-testid="desktop-labels">
        {getLessonTypeLabel("lecture")}|{getLessonTypeLabel("missing")}|{getLessonTypeLabel(null)}
      </span>
      <button type="button" onClick={() => schedule[0] && onDeleteLesson(schedule[0].id)}>
        Delete lesson
      </button>
    </div>
  ),
}))

vi.mock("@/components/schedule/ScheduleMobileView", () => ({
  ScheduleMobileView: ({
    schedule,
    onDeleteLesson,
  }: {
    schedule: Array<{ id: string }>
    onDeleteLesson: (id: string) => void
  }) => (
    <div data-testid="mobile-view">
      <button type="button" onClick={() => schedule[0] && onDeleteLesson(schedule[0].id)}>
        Delete lesson
      </button>
    </div>
  ),
}))

vi.mock("@/components/schedule/ScheduleDialogs", () => ({
  ScheduleDialogs: () => <div data-testid="schedule-dialogs" />,
}))

vi.mock("@/components/schedule/ScheduleShortcutsOverlay", () => ({
  ScheduleShortcutsOverlay: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? (
      <div data-testid="shortcuts-overlay">
        <button type="button" onClick={onClose}>
          Close shortcuts
        </button>
      </div>
    ) : null,
}))

vi.mock("@/components/schedule/ScheduleMiniCalendar", () => ({
  ScheduleMiniCalendar: ({
    lessonDays,
    month,
    nowTick,
    onMonthChange,
  }: {
    lessonDays: Set<number>
    month?: Date
    nowTick?: Date
    onMonthChange?: (next: Date) => void
  }) => (
    <aside
      data-testid="mini-calendar"
      data-days={[...lessonDays].join(",")}
      data-month={month?.getMonth()}
      data-now={nowTick?.getTime()}
    >
      <button type="button" onClick={() => onMonthChange?.(new Date(2026, 8, 1))}>
        show-september
      </button>
    </aside>
  ),
}))

vi.mock("@/components/schedule/ScheduleSettingsPanel", () => ({
  ScheduleSettingsPanel: (props: {
    open: boolean
    onClose: () => void
    googleCalendarUrl: string | null
    googleCalendarDisabledReason?: string
  }) => {
    const { open, onClose } = props
    useEffect(() => {
      settingsPanelState.props = props
    })
    return open ? (
      <div data-testid="settings-panel">
        <button type="button" onClick={onClose}>
          Close settings
        </button>
      </div>
    ) : null
  },
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
    onCancel,
  }: {
    open: boolean
    onConfirm: () => void
    onCancel: () => void
  }) =>
    open ? (
      <div role="dialog" data-testid="confirm-delete">
        <button type="button" onClick={onConfirm}>
          Confirm delete
        </button>
        <button type="button" onClick={onCancel}>
          Cancel delete
        </button>
      </div>
    ) : null,
}))

vi.mock("@/components/settings", async () => {
  const { Alert, Snackbar } = await import("@/components/settings/ui/Feedback")
  return { Alert, Snackbar }
})

vi.mock("@/components/error/FeatureErrorBoundary", () => ({
  FeatureErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("framer-motion", async () => {
  const actual = await vi.importActual<typeof import("framer-motion")>("framer-motion")
  return {
    LazyMotion: ({ children }: { children: ReactNode }) => <>{children}</>,
    domAnimation: {},
    AnimatePresence: (props: ComponentProps<typeof actual.AnimatePresence>) =>
      motionState.real ? <actual.AnimatePresence {...props} /> : <>{props.children}</>,
    m: {
      div: (props: ComponentProps<typeof actual.m.div>) =>
        motionState.real ? <actual.m.div {...props} /> : <div>{props.children as ReactNode}</div>,
    },
  }
})

/** The page reads only the id and the role of the signed-in user. */
const viewer = (user: { id?: string; role: string }) => user as ScheduleData["user"]

async function renderSchedule(timeZone?: string, Page: ComponentType = Schedule) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const result = await renderWithRouter({
    ui: timeZone
      ? () => (
          <CampusTimezoneProvider timeZone={timeZone}>
            <Page />
          </CampusTimezoneProvider>
        )
      : Page,
    path: "/schedule",
    initialPath: "/schedule",
    queryClient,
    authProvider: false,
  })
  return result
}

let rerenderMountedSchedule: (() => void) | undefined

function ScheduleRerenderHarness() {
  const [, forceRender] = useReducer((revision: number) => revision + 1, 0)

  useEffect(() => {
    rerenderMountedSchedule = () => forceRender()
    return () => {
      rerenderMountedSchedule = undefined
    }
  }, [forceRender])

  return (
    <AuthBootstrapContext.Provider value={authState.bootstrapPending}>
      <Schedule />
    </AuthBootstrapContext.Provider>
  )
}

describe("Schedule page behavior", () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem("ue:language", "en")
    vi.clearAllMocks()

    acceptBrowserSessionGeneration()
    authState.user = { id: "fixture-account", role: "student" }
    authState.loading = false
    authState.bootstrapPending = false
    scheduleState.isLoading = false
    scheduleState.error = null
    scheduleState.schedule = [baseLesson]
    scheduleState.rawSchedule = [baseLesson]
    scheduleState.weekdayBackend = ["Monday"]
    scheduleState.weekdayLabels = ["Monday"]
    scheduleState.weekdayShort = ["Mon"]
    scheduleState.hasToday = false
    scheduleState.todayIdx = 0
    scheduleState.user = viewer({ role: "student" })
    scheduleState.currentLesson = null
    scheduleState.nextLesson = null
    scheduleState.nowTick = new Date("2024-03-25T08:00:00.000Z")
    scheduleState.currentParity = "odd"
    scheduleState.todayLessons = []
    scheduleState.selectedGroup = null
    scheduleState.weekdayConfigs = []
    scheduleState.groups = []
    scheduleState.isOwnScheduleSettled = false
    scheduleState.isScheduleSettled = false
    uiState.weekOffset = 0
    uiState.showPastLessons = true
    uiState.hiddenWeekdays = []
    uiState.setWeekOffset.mockClear()
    uiState.toggleWeekday.mockClear()
    urlState.params = {}
    urlState.setParam.mockClear()
    mediaState.mobile = false
    mediaState.reduced = false
    mediaState.online = true
    pageState.activeDialog = null
    pageState.selectedLesson = null
    pageState.snackbarMessage = null
    pageState.snackbarSeverity = "success"
    keyboardState.options = null
    settingsPanelState.props = null
    motionState.real = false
    scrollToElement.mockClear()
    apiMocks.delete.mockResolvedValue({})
    vi.mocked(scheduleState.applyScheduleUpdate).mockImplementation((update) => {
      update(scheduleState.rawSchedule)
      return undefined
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
  })

  it.each([
    { name: "loading", user: null, loading: true, pending: true },
    { name: "auth loading after bootstrap", user: null, loading: true, pending: false },
    { name: "pending bootstrap", user: null, loading: false, pending: true },
    {
      name: "a role-only placeholder",
      user: { id: "ssr-stub", role: "student" },
      loading: false,
      pending: true,
    },
    {
      name: "a synthetic Lighthouse identity in a normal build",
      user: { id: "lhci-synthetic", role: "student" },
      loading: false,
      pending: true,
    },
  ])("offers settings only after an owner replaces $name", async ({ user, loading, pending }) => {
    authState.user = user
    authState.loading = loading
    authState.bootstrapPending = pending
    await renderSchedule(undefined, ScheduleRerenderHarness)
    const rerender = rerenderMountedSchedule
    if (!rerender) throw new Error("Schedule rerender harness is not mounted")

    expect(screen.queryByRole("button", { name: "Open settings" })).not.toBeInTheDocument()
    act(() => {
      authState.user = { id: "fixture-account", role: "student" }
      authState.loading = false
      authState.bootstrapPending = false
      rerender()
    })
    const settings = screen.getByRole("button", { name: "Open settings" })
    expect(settings).toBeEnabled()
    fireEvent.click(settings)
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
  })

  it("keeps settings available for a confirmed owner while offline and verifying", async () => {
    mediaState.online = false
    authState.bootstrapPending = true
    await renderSchedule(undefined, ScheduleRerenderHarness)
    const rerender = rerenderMountedSchedule
    if (!rerender) throw new Error("Schedule rerender harness is not mounted")

    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
    act(() => {
      authState.loading = true
      rerender()
    })
    expect(screen.getByRole("button", { name: "Open settings" })).toBeEnabled()
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
  })

  it("offers settings when an ownerless bootstrap settles signed out", async () => {
    authState.user = null
    authState.loading = false
    authState.bootstrapPending = true
    await renderSchedule(undefined, ScheduleRerenderHarness)
    const rerender = rerenderMountedSchedule
    if (!rerender) throw new Error("Schedule rerender harness is not mounted")

    expect(screen.queryByRole("button", { name: "Open settings" })).not.toBeInTheDocument()
    act(() => {
      authState.bootstrapPending = false
      rerender()
    })
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
  })

  it("offers settings when a placeholder is settled without a confirmed owner", async () => {
    authState.user = { id: "ssr-stub", role: "student" }
    authState.bootstrapPending = true
    await renderSchedule(undefined, ScheduleRerenderHarness)
    const rerender = rerenderMountedSchedule
    if (!rerender) throw new Error("Schedule rerender harness is not mounted")

    expect(screen.queryByRole("button", { name: "Open settings" })).not.toBeInTheDocument()
    act(() => {
      authState.bootstrapPending = false
      rerender()
    })
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
  })

  it("offers settings when browser storage is unavailable and bootstrap has settled without a confirmed owner", async () => {
    const originalGetItem = Storage.prototype.getItem
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (key === "ecosystem.session.generation.v1") throw new Error("storage unavailable")
      return originalGetItem.call(this, key)
    })
    try {
      expect(getConfirmedUserId({ user: authState.user as UserState, loading: false })).toBeNull()
      await renderSchedule(undefined, ScheduleRerenderHarness)
      fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
      expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
    } finally {
      getItem.mockRestore()
    }
  })

  it("keeps the Lighthouse build settings available without an owner", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    authState.user = { id: "lhci-synthetic", role: "student" }
    authState.loading = false
    authState.bootstrapPending = true
    await renderSchedule(undefined, ScheduleRerenderHarness)

    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
  })

  it("keeps settings during same-account verification and clears them on sign-out", async () => {
    acceptBrowserSessionGeneration()
    const user = { id: "fixture-account", role: "student" }
    authState.user = user
    expect(getConfirmedUserId({ user: user as UserState, loading: false })).toBe(user.id)
    await renderSchedule(undefined, ScheduleRerenderHarness)
    const rerender = rerenderMountedSchedule
    if (!rerender) throw new Error("Schedule rerender harness is not mounted")
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()

    act(() => {
      authState.loading = true
      rerender()
    })
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
    act(() => {
      authState.loading = false
      rerender()
    })
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()

    act(() => {
      authState.user = null
      rerender()
    })
    expect(screen.queryByTestId("settings-panel")).not.toBeInTheDocument()
    act(() => {
      authState.user = user
      rerender()
    })
    expect(screen.queryByTestId("settings-panel")).not.toBeInTheDocument()
  })

  it("moves the mini-calendar lesson dots with the month the calendar shows", async () => {
    await renderSchedule()
    fireEvent.click(screen.getByRole("button", { name: "show-september" }))

    expect(screen.getByTestId("mini-calendar")).toHaveAttribute("data-month", "8")
    expect(screen.getByTestId("mini-calendar")).toHaveAttribute("data-days", "7")
  })

  it("renders desktop controls and toggles settings and shortcuts", async () => {
    await renderSchedule()

    expect(screen.getByTestId("desktop-view")).toBeInTheDocument()
    expect(screen.getByTestId("mini-calendar")).toBeInTheDocument()
    expect(screen.getByTestId("desktop-labels")).toHaveTextContent("Lecture|missing|")

    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(screen.getByTestId("settings-panel")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }))
    expect(screen.queryByTestId("settings-panel")).not.toBeInTheDocument()

    expect(keyboardState.options).not.toBeNull()
    act(() => {
      keyboardState.options.onEdit()
      keyboardState.options.onDelete()
    })
    expect(screen.queryByTestId("confirm-delete")).not.toBeInTheDocument()
    act(() => keyboardState.options.onToggleShortcuts())
    await waitFor(() => expect(screen.getByTestId("shortcuts-overlay")).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Close shortcuts" }))
    expect(screen.queryByTestId("shortcuts-overlay")).not.toBeInTheDocument()
  })

  it("opens the lesson at the active keyboard grid cell with Enter", async () => {
    await renderSchedule()

    expect(keyboardState.options).toMatchObject({
      onOpen: expect.any(Function),
    })

    act(() => keyboardState.options.onOpen(0, 0))

    expect(pageState.openDialog).toHaveBeenCalledWith("details", baseLesson)
  })

  it("opens the details of the lesson the URL sync hands over", async () => {
    await renderSchedule()
    const [lessons, openLesson] = vi.mocked(useScheduleURLSync).mock.lastCall!
    expect(lessons).toBe(scheduleState.rawSchedule)
    expect(pageState.openDialog).not.toHaveBeenCalled()

    act(() => openLesson!(baseLesson))

    expect(pageState.openDialog).toHaveBeenCalledExactlyOnceWith("details", baseLesson)
  })

  it("maps keyboard columns to the visible weekdays", async () => {
    const tuesdayLesson = { ...baseLesson, id: "lesson-tuesday", weekday: "Tuesday" }
    scheduleState.weekdayBackend = ["Monday", "Tuesday"]
    scheduleState.weekdayLabels = ["Monday", "Tuesday"]
    scheduleState.hasToday = true
    scheduleState.todayIdx = 1
    scheduleState.schedule = [baseLesson, tuesdayLesson]
    scheduleState.rawSchedule = [baseLesson, tuesdayLesson]
    uiState.hiddenWeekdays = [0]

    await renderSchedule()

    expect(keyboardState.options.colCount).toBe(1)
    expect(keyboardState.options.todayColIdx).toBe(0)
    act(() => keyboardState.options.onOpen(0, 0))

    expect(pageState.openDialog).toHaveBeenCalledWith("details", tuesdayLesson)
  })

  it("renders mobile view and resets a filter that hides every lesson", async () => {
    mediaState.mobile = true
    uiState.showPastLessons = false
    scheduleState.hasToday = true
    // Without a campus zone the page reads the browser's wall clock, so build the
    // instant from local parts to keep the lesson in the past in any host zone.
    scheduleState.nowTick = new Date(2024, 2, 25, 10, 15)
    scheduleState.schedule = [{ ...baseLesson, end_time: "10:05" }]
    scheduleState.rawSchedule = [...scheduleState.schedule]

    await renderSchedule()

    expect(screen.getByTestId("mobile-view")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /reset filters/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /reset filters/i }))
    expect(uiState.resetPreferences).toHaveBeenCalledOnce()
  })

  it.each([
    ["UTC", "21:00", "21:15", "21:45"],
    ["Europe/Moscow", "00:00", "00:15", "00:45"],
  ])("filters past lessons against %s campus time", async (zone, pastStart, start, end) => {
    const current = { ...baseLesson, id: "campus-current", start_time: start, end_time: end }
    const past = { ...baseLesson, id: "campus-past", start_time: pastStart, end_time: start }
    uiState.showPastLessons = false
    scheduleState.hasToday = true
    scheduleState.nowTick = new Date("2026-10-18T21:30:00Z")
    scheduleState.schedule = [past, current]
    scheduleState.rawSchedule = [past, current]
    scheduleState.currentLesson = current

    await renderSchedule(zone)

    expect(screen.getByTestId("visible-lesson-ids")).toHaveTextContent(/^campus-current$/)
    expect(screen.queryByRole("button", { name: /reset filters/i })).not.toBeInTheDocument()
  })

  it("filters past lessons encoded as ISO 8601 timestamps as well as HH:MM", async () => {
    const isoPast = {
      ...baseLesson,
      id: "iso-past",
      start_time: "1970-01-05T09:00:00",
      end_time: "1970-01-05T10:30:00",
    }
    const isoFuture = {
      ...baseLesson,
      id: "iso-future",
      start_time: "1970-01-05T11:15:00",
      end_time: "1970-01-05T12:45:00",
    }
    const hhmmPast = {
      ...baseLesson,
      id: "hhmm-past",
      start_time: "08:00",
      end_time: "09:30",
    }
    const hhmmFuture = {
      ...baseLesson,
      id: "hhmm-future",
      start_time: "13:00",
      end_time: "14:30",
    }
    uiState.showPastLessons = false
    scheduleState.hasToday = true
    scheduleState.nowTick = new Date("2026-10-18T11:00:00Z")
    scheduleState.schedule = [isoPast, isoFuture, hhmmPast, hhmmFuture]
    scheduleState.rawSchedule = [...scheduleState.schedule]

    await renderSchedule("UTC")

    expect(screen.getByTestId("visible-lesson-ids")).toHaveTextContent(/^iso-future,hhmm-future$/)
  })

  it("ignores stale keyboard cells and an unavailable current weekday index", async () => {
    scheduleState.hasToday = true
    scheduleState.todayIdx = 99
    await renderSchedule()
    expect(keyboardState.options.todayColIdx).toBe(-1)
    act(() => keyboardState.options.onOpen(99, 99))
    expect(pageState.openDialog).not.toHaveBeenCalled()
    expect(screen.getByTestId("desktop-view")).toBeInTheDocument()
  })

  it("shows a load error and retries the schedule request", async () => {
    scheduleState.error = new Error("network")
    await renderSchedule()

    expect(screen.getByText("Failed to load schedule")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /retry/i }))
    expect(scheduleState.refresh).toHaveBeenCalledOnce()
  })

  it("does not present a failed load without lessons as an empty week", async () => {
    scheduleState.error = new Error("network")
    scheduleState.schedule = []
    scheduleState.rawSchedule = []
    await renderSchedule()

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load schedule")
    expect(screen.queryByTestId("desktop-view")).not.toBeInTheDocument()
    expect(screen.queryByTestId("mobile-view")).not.toBeInTheDocument()
  })

  it("keeps cached lessons and the offline fallback views when a load fails", async () => {
    scheduleState.error = new Error("network")
    await renderSchedule()
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(screen.getByTestId("desktop-view")).toBeInTheDocument()
    cleanup()

    scheduleState.schedule = []
    scheduleState.rawSchedule = []
    mediaState.online = false
    await renderSchedule()
    expect(screen.getByTestId("desktop-view")).toBeInTheDocument()
  })

  it("renders the skeleton while schedule data is loading", async () => {
    scheduleState.isLoading = true
    await renderSchedule()

    expect(screen.getByTestId("schedule-skeleton")).toBeInTheDocument()
    expect(screen.queryByTestId("desktop-view")).not.toBeInTheDocument()
  })

  it("keeps the schedule when today is unavailable or lesson times are malformed", async () => {
    uiState.showPastLessons = false
    scheduleState.hasToday = false
    await renderSchedule()
    expect(screen.getByTestId("desktop-view")).toBeInTheDocument()

    cleanup()
    scheduleState.hasToday = true
    scheduleState.schedule = [
      { ...baseLesson, id: "no-end", end_time: "" },
      { ...baseLesson, id: "invalid-end", end_time: "not-a-time" },
      { ...baseLesson, id: "other-day", weekday: "Tuesday", end_time: "09:00" },
    ]
    scheduleState.rawSchedule = [...scheduleState.schedule]
    await renderSchedule()
    expect(screen.getByTestId("desktop-view")).toBeInTheDocument()
  })

  it.each([false, true])(
    "respects reduced motion %s when scrolling to the current lesson",
    async (reduced) => {
      mediaState.reduced = reduced
      scheduleState.hasToday = true
      scheduleState.currentLesson = scheduleState.schedule[0]!

      await renderSchedule()

      expect(scrollToElement).toHaveBeenCalledWith("lesson-card-lesson-42", {
        behavior: reduced ? "instant" : "smooth",
        block: "center",
      })
    }
  )

  it("does not scroll to today's current lesson when another week is shown", async () => {
    scheduleState.hasToday = false
    scheduleState.currentLesson = scheduleState.schedule[0]!

    await renderSchedule()

    expect(scrollToElement).toHaveBeenCalledWith(null, {
      behavior: "smooth",
      block: "center",
    })
  })

  it("optimistically deletes a lesson online and refreshes after success", async () => {
    await renderSchedule()

    fireEvent.click(screen.getByRole("button", { name: "Delete lesson" }))
    expect(screen.getByTestId("confirm-delete")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }))

    await waitFor(() => expect(apiMocks.delete).toHaveBeenCalledWith("/schedule/lesson-42"))
    expect(scheduleState.applyScheduleUpdate).toHaveBeenCalledOnce()
    expect(scheduleState.refresh).toHaveBeenCalledOnce()
    expect(pageState.showSnackbar).toHaveBeenCalledWith(expect.any(String))
  })

  it("rolls back an optimistic delete while offline", async () => {
    mediaState.online = false
    await renderSchedule()

    fireEvent.click(screen.getByRole("button", { name: "Delete lesson" }))
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }))

    await waitFor(() =>
      expect(pageState.showSnackbar).toHaveBeenCalledWith(expect.any(String), "error")
    )
    expect(apiMocks.delete).not.toHaveBeenCalled()
    expect(scheduleState.applyScheduleUpdate).toHaveBeenCalledTimes(2)
  })

  it("rolls back an optimistic delete when the backend rejects it", async () => {
    apiMocks.delete.mockRejectedValueOnce(new Error("delete failed"))
    await renderSchedule()

    fireEvent.click(screen.getByRole("button", { name: "Delete lesson" }))
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }))

    await waitFor(() =>
      expect(pageState.showSnackbar).toHaveBeenCalledWith(expect.any(String), "error")
    )
    expect(scheduleState.applyScheduleUpdate).toHaveBeenCalledTimes(2)
    expect(scheduleState.refresh).not.toHaveBeenCalled()
  })

  it("routes keyboard edit and delete callbacks for privileged users", async () => {
    authState.user = { role: "admin" }
    scheduleState.user = viewer({ role: "admin" })
    pageState.selectedLesson = scheduleState.schedule[0]!
    await renderSchedule()

    act(() => keyboardState.options.onEdit())
    expect(pageState.openDialog).toHaveBeenCalledWith("edit", scheduleState.schedule[0])

    act(() => keyboardState.options.onDelete())
    await waitFor(() => expect(screen.getByTestId("confirm-delete")).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Cancel delete" }))
    expect(screen.queryByTestId("confirm-delete")).not.toBeInTheDocument()
  })

  it("allows teachers to use keyboard edit and delete callbacks", async () => {
    authState.user = { id: "teacher-1", role: "teacher" }
    scheduleState.user = viewer({ id: "teacher-1", role: "teacher" })
    scheduleState.schedule = [{ ...baseLesson, creator_id: "teacher-1" }]
    pageState.selectedLesson = scheduleState.schedule[0]!
    await renderSchedule()

    act(() => keyboardState.options.onEdit())
    expect(pageState.openDialog).toHaveBeenCalledWith("edit", scheduleState.schedule[0])
    act(() => keyboardState.options.onDelete())
    await waitFor(() => expect(screen.getByTestId("confirm-delete")).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Cancel delete" }))
  })

  it.each([
    ["created by another teacher", "teacher-2"],
    ["seeded without a creator", null],
  ])("ignores keyboard edit and delete for a lesson %s", async (_label, creator) => {
    authState.user = { id: "teacher-1", role: "teacher" }
    scheduleState.user = viewer({ id: "teacher-1", role: "teacher" })
    scheduleState.schedule = [{ ...baseLesson, creator_id: creator }]
    pageState.selectedLesson = scheduleState.schedule[0]!
    await renderSchedule()

    act(() => keyboardState.options.onEdit())
    act(() => keyboardState.options.onDelete())

    expect(pageState.openDialog).not.toHaveBeenCalledWith("edit", expect.anything())
    expect(screen.queryByTestId("confirm-delete")).not.toBeInTheDocument()
  })

  it("announces a success toast politely and lets an error toast interrupt", async () => {
    const { container } = await renderSchedule(undefined, ScheduleRerenderHarness)
    const rerender = rerenderMountedSchedule
    if (!rerender) throw new Error("Schedule rerender harness is not mounted")
    // The toast's live region is mounted, empty, before any message: a live
    // region inserted already holding its text can be skipped.
    const regions = [
      ...container.querySelectorAll('[aria-live="polite"][aria-atomic="true"].sr-only'),
    ]
    expect(regions.map((region) => region.textContent)).not.toContain("Lesson saved")

    act(() => {
      pageState.snackbarMessage = "Lesson saved"
      pageState.snackbarSeverity = "success"
      rerender()
    })
    const saved = screen.getByText("Lesson saved", { ignore: ".sr-only" }).closest("[role]")
    // A success is a polite status, never an alert; the region speaks it, so
    // the toast is not live itself and the message is heard once.
    expect(saved).toHaveAttribute("role", "status")
    expect(saved).toHaveAttribute("aria-live", "off")
    const region = regions.find((candidate) => candidate.textContent === "Lesson saved")
    expect(region).toBeDefined()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    act(() => {
      pageState.snackbarMessage = "Could not save the lesson"
      pageState.snackbarSeverity = "error"
      rerender()
    })
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save the lesson")
    expect(region).toBeEmptyDOMElement()
  })

  it("announces positive and negative week offsets", async () => {
    uiState.weekOffset = 2
    const { rerender } = await renderSchedule()
    const weekStatus = screen.getByText(/\+2/u, { selector: '[role="status"]' })
    expect(weekStatus).toHaveTextContent("+2")

    uiState.weekOffset = -2
    rerender(<Schedule />)
    expect(screen.getByText(/-2/u, { selector: '[role="status"]' })).toHaveTextContent("-2")
  })

  it("shares the current instant without resetting the calendar's chosen month", async () => {
    scheduleState.nowTick = new Date(2026, 5, 30, 23, 59, 45)
    await renderSchedule(undefined, ScheduleRerenderHarness)

    expect(screen.getByTestId("mini-calendar")).toHaveAttribute(
      "data-now",
      String(scheduleState.nowTick.getTime())
    )

    fireEvent.click(screen.getByRole("button", { name: "show-september" }))
    expect(screen.getByTestId("mini-calendar")).toHaveAttribute("data-month", "8")
    expect(screen.getByTestId("mini-calendar")).toHaveAttribute("data-days", "7")

    scheduleState.nowTick = new Date(2026, 6, 1, 0, 0, 15)
    act(() => {
      if (!rerenderMountedSchedule) {
        throw new Error("Schedule rerender harness is not mounted")
      }
      rerenderMountedSchedule()
    })

    expect(screen.getByTestId("mini-calendar")).toHaveAttribute(
      "data-now",
      String(scheduleState.nowTick.getTime())
    )
    expect(screen.getByTestId("mini-calendar")).toHaveAttribute("data-month", "8")
    expect(screen.getByTestId("mini-calendar")).toHaveAttribute("data-days", "7")
  })

  it("acts on the keyboard-focused grid cell for e/Delete instead of stale selectedLesson", async () => {
    const secondLesson = {
      ...baseLesson,
      id: "lesson-99",
      weekday: "Tuesday",
      subject: "Discrete Math",
    }
    scheduleState.user = viewer({ role: "admin" })
    scheduleState.weekdayBackend = ["Monday", "Tuesday", "Wednesday"]
    scheduleState.weekdayLabels = ["Monday", "Tuesday", "Wednesday"]
    scheduleState.weekdayShort = ["Mon", "Tue", "Wed"]
    scheduleState.schedule = [baseLesson, secondLesson]
    scheduleState.rawSchedule = [baseLesson, secondLesson]
    pageState.selectedLesson = baseLesson

    await renderSchedule()

    // Focus Tuesday row 0 (secondLesson) and press 'e' -> edits secondLesson, NOT stale baseLesson.
    expect(keyboardState.options.onSelect).toBeTypeOf("function")
    act(() => keyboardState.options.onSelect(0, 1))
    act(() => keyboardState.options.onEdit())
    expect(pageState.openDialog).toHaveBeenCalledWith("edit", secondLesson)

    // Press Delete on Tuesday row 0 -> requests deletion of secondLesson.
    act(() => keyboardState.options.onDelete())
    await waitFor(() => expect(screen.getByTestId("confirm-delete")).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }))
    await waitFor(() => expect(apiMocks.delete).toHaveBeenCalledWith("/schedule/lesson-99"))

    // Focus an empty cell (Wednesday row 0) -> e/Delete must NOT act on stale selectedLesson.
    vi.mocked(pageState.openDialog).mockClear()
    act(() => keyboardState.options.onSelect(0, 2))
    act(() => keyboardState.options.onEdit())
    act(() => keyboardState.options.onDelete())
    expect(pageState.openDialog).not.toHaveBeenCalled()
    expect(screen.queryByTestId("confirm-delete")).not.toBeInTheDocument()

    // Clearing focus via Escape restores fallback to selectedLesson.
    act(() => keyboardState.options.onClear())
    act(() => keyboardState.options.onEdit())
    expect(pageState.openDialog).toHaveBeenCalledWith("edit", baseLesson)
  })
  it("opens the week named in the address bar", async () => {
    urlState.params = { w: 3 }

    await renderSchedule()

    expect(uiState.setWeekOffset).toHaveBeenCalledExactlyOnceWith(3)
  })

  it("writes a week chosen on the page to the address bar", async () => {
    await renderSchedule(undefined, ScheduleRerenderHarness)
    const rerender = rerenderMountedSchedule
    if (!rerender) throw new Error("Schedule rerender harness is not mounted")
    expect(urlState.setParam).not.toHaveBeenCalled()

    act(() => {
      uiState.weekOffset = 2
      rerender()
    })

    expect(urlState.setParam).toHaveBeenCalledExactlyOnceWith("w", 2)
  })

  const linkedGroups = [
    { id: "group-1", name: "First" },
    { id: "group-2", name: "Second" },
  ]

  it("opens the lesson of a linked group only once the page is on that group", async () => {
    const linked: Lesson = { ...baseLesson, id: "lesson-99", group_id: "group-2" }
    urlState.params = { group: "group-2", lesson: linked.id }
    scheduleState.groups = linkedGroups
    scheduleState.selectedGroup = "group-1"
    scheduleState.isScheduleSettled = true
    await renderSchedule(undefined, ScheduleRerenderHarness)
    expect(scheduleState.setSelectedGroup).toHaveBeenCalledExactlyOnceWith("group-2")
    expect(pageState.openDialog).not.toHaveBeenCalled()

    act(() => {
      scheduleState.selectedGroup = "group-2"
      scheduleState.rawSchedule = [linked]
      rerenderMountedSchedule!()
    })

    expect(pageState.openDialog).toHaveBeenCalledExactlyOnceWith("details", linked)
    // The change closes the dialogs of the old group; the lesson opens after that.
    expect(vi.mocked(pageState.closeDialog).mock.invocationCallOrder.at(-1)!).toBeLessThan(
      vi.mocked(pageState.openDialog).mock.invocationCallOrder[0]!
    )
    expect(pageState.showSnackbar).not.toHaveBeenCalled()
  })

  it.each([
    ["the linked group does not hold", "group-1"],
    ["a group that no longer exists held", "group-9"],
  ])("reports a linked lesson that %s as missing", async (_case, group) => {
    urlState.params = { group, lesson: "lesson-gone" }
    scheduleState.groups = linkedGroups
    scheduleState.selectedGroup = "group-1"
    scheduleState.isScheduleSettled = true

    await renderSchedule()

    expect(pageState.showSnackbar).toHaveBeenCalledExactlyOnceWith(
      "This lesson is no longer in the schedule.",
      "error"
    )
    expect(pageState.openDialog).not.toHaveBeenCalled()
  })

  it("waits for the linked group's lessons before it calls one missing", async () => {
    urlState.params = { group: "group-1", lesson: "lesson-gone" }
    scheduleState.groups = linkedGroups
    scheduleState.selectedGroup = "group-1"

    await renderSchedule()

    expect(pageState.showSnackbar).not.toHaveBeenCalled()
    expect(urlState.setParams).not.toHaveBeenCalled()
  })

  it("passes no keyboard column for today when the campus day is unavailable", async () => {
    scheduleState.hasToday = false
    await renderSchedule()

    expect(keyboardState.options.todayColIdx).toBe(-1)
  })

  it.each([
    ["has no lessons today", [], false],
    ["has lessons today and none is left", [baseLesson], true],
  ])(
    "tells the views whether a day that %s is complete",
    async (_label, todayLessons, complete) => {
      scheduleState.hasToday = true
      scheduleState.currentLesson = null
      scheduleState.nextLesson = null
      scheduleState.todayLessons = todayLessons

      await renderSchedule()

      expect(screen.getByTestId("desktop-view")).toHaveAttribute(
        "data-today-complete",
        String(complete)
      )
    }
  )

  it("explains a disabled calendar export to the settings panel only when no lesson can be exported", async () => {
    scheduleState.selectedGroup = "group-1"
    scheduleState.weekdayConfigs = [
      { id: "mon", backend: ["Monday"], long: "Monday", short: "Mon" },
    ]
    scheduleState.schedule = [{ ...baseLesson, parity: "both" }]
    scheduleState.rawSchedule = [...scheduleState.schedule]

    await renderSchedule("Europe/Istanbul")
    expect(settingsPanelState.props?.googleCalendarUrl).toContain(
      "https://calendar.google.com/calendar/r/eventedit"
    )
    expect(settingsPanelState.props?.googleCalendarDisabledReason).toBeUndefined()
    cleanup()

    scheduleState.schedule = []
    scheduleState.rawSchedule = []
    await renderSchedule("Europe/Istanbul")
    expect(settingsPanelState.props?.googleCalendarUrl).toBeNull()
    expect(settingsPanelState.props?.googleCalendarDisabledReason).toBe(
      "No displayed lesson occurs in the selected week with the current filters."
    )
  })

  it("anchors the toast at the bottom centre of the page", async () => {
    pageState.snackbarMessage = "Lesson saved"

    await renderSchedule()

    // The fixed box the shared Snackbar places the visible toast in.
    const box = document.querySelector<HTMLElement>(".z-toast")
    expect(box).toHaveTextContent("Lesson saved")
    expect(box).toHaveClass("inset-x-4", "flex", "justify-center", "md:bottom-8")
    expect(box).not.toHaveClass("top-1/2")
    expect(box).not.toHaveClass("left-1/2", "-translate-x-1/2")
  })

  it.each([false, true])(
    "shows the lesson view on the first paint, not faded in (reduced motion %s)",
    async (reduced) => {
      motionState.real = true
      mediaState.reduced = reduced
      await renderSchedule()

      const view = screen.getByTestId("desktop-view").parentElement
      expect(view).toHaveStyle({ opacity: "1" })
    }
  )
})
