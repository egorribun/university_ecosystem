import { useSyncExternalStore, type ReactNode } from "react"
import { createInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { LazyMotion, domAnimation } from "framer-motion"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { Lesson, LessonTypeConfig, WeekdayConfig } from "@/components/schedule/scheduleUtils"
import { AuthBootstrapContext } from "@/contexts/AuthBootstrapContext"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"

interface TestUser {
  id: string
  role: string
}

interface ScheduleFixtureState {
  authUser: TestUser | null
  authLoading: boolean
  bootstrapPending: boolean
  isOnline: boolean
  isMobile: boolean
  prefersReduced: boolean
  isLoading: boolean
  isIdentityUnconfirmed: boolean
  isPrivateIdentityUnavailable: boolean
  error: Error | null
  selectedGroup: string | null
  currentParity: "odd" | "even" | null
  schedule: Lesson[]
  rawSchedule: Lesson[]
  weekdayConfigs: WeekdayConfig[]
  weekdayBackend: string[]
  weekdayLabels: string[]
  weekdayShort: string[]
  lessonTypeConfigs: LessonTypeConfig[]
  lessonTypeOptions: { value: string; label: string }[]
  lessonTypeLabels: Map<string, string>
  hasToday: boolean
  todayIdx: number
  nowTick: Date
  user: TestUser | null
}

const linearAlgebraLesson: Lesson = {
  id: "lesson-1",
  group_id: "group-1",
  weekday: "monday",
  parity: "both",
  start_time: "09:15",
  end_time: "10:45",
  subject: "Linear Algebra",
  teacher: "Ada Lovelace",
  room: "B-202",
  lesson_type: "lecture",
  creator_id: "admin-1",
}

const quantumMechanicsLesson: Lesson = {
  id: "lesson-2",
  group_id: "group-1",
  weekday: "tuesday",
  parity: "both",
  start_time: "11:00",
  end_time: "12:30",
  subject: "Quantum Mechanics",
  teacher: "Emmy Noether",
  room: "C-305",
  lesson_type: "lecture",
  creator_id: "admin-1",
}

function createInitialFixtureState(): ScheduleFixtureState {
  const defaultLessons = [linearAlgebraLesson, quantumMechanicsLesson]
  return {
    authUser: { id: "admin-1", role: "admin" },
    authLoading: false,
    bootstrapPending: false,
    isOnline: true,
    isMobile: false,
    prefersReduced: false,
    isLoading: false,
    isIdentityUnconfirmed: false,
    isPrivateIdentityUnavailable: false,
    error: null,
    selectedGroup: "group-1",
    currentParity: "odd",
    schedule: defaultLessons,
    rawSchedule: defaultLessons,
    weekdayConfigs: [
      { id: "mon", backend: ["monday"], long: "Monday", short: "Mon" },
      { id: "tue", backend: ["tuesday"], long: "Tuesday", short: "Tue" },
    ],
    weekdayBackend: ["monday", "tuesday"],
    weekdayLabels: ["Monday", "Tuesday"],
    weekdayShort: ["Mon", "Tue"],
    lessonTypeConfigs: [
      { id: "lecture", backend: ["lecture"], label: "Lecture", color: "var(--badge-lec)" },
    ],
    lessonTypeOptions: [{ value: "lecture", label: "Lecture" }],
    lessonTypeLabels: new Map([["lecture", "Lecture"]]),
    hasToday: false,
    todayIdx: 0,
    nowTick: new Date("2026-10-18T21:30:00Z"),
    user: { id: "admin-1", role: "admin" },
  }
}

const harness = vi.hoisted(() => {
  let nativeRaf: ((callback: FrameRequestCallback) => number) | null = null
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    const boundNativeRaf = window.requestAnimationFrame.bind(window)
    nativeRaf = boundNativeRaf
    const proxyRaf: typeof window.requestAnimationFrame = (callback) =>
      window.requestAnimationFrame === proxyRaf
        ? boundNativeRaf(callback)
        : window.requestAnimationFrame(callback)
    window.requestAnimationFrame = proxyRaf
  }

  const listeners = new Set<() => void>()
  let state: ScheduleFixtureState | null = null

  const emit = () => {
    listeners.forEach((listener) => listener())
  }

  return {
    apiDelete: vi.fn(),
    refresh: vi.fn(),
    setSelectedGroup: vi.fn(),
    setCurrentParity: vi.fn(),
    flushNativeAnimationFrame: () =>
      new Promise<void>((resolve) => {
        if (!nativeRaf) {
          resolve()
          return
        }
        nativeRaf(() => {
          nativeRaf?.(() => resolve())
        })
      }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getState: (): ScheduleFixtureState => {
      if (!state) throw new Error("Schedule test fixture was not initialized")
      return state
    },
    reset: (next: ScheduleFixtureState) => {
      state = next
      emit()
    },
    update: (patch: Partial<ScheduleFixtureState>) => {
      if (!state) throw new Error("Schedule test fixture was not initialized")
      state = { ...state, ...patch }
      emit()
    },
    applyScheduleUpdate: (updater: (prev: Lesson[]) => Lesson[]) => {
      if (!state) throw new Error("Schedule test fixture was not initialized")
      const updated = updater(state.rawSchedule)
      state = {
        ...state,
        schedule: updated,
        rawSchedule: updated,
      }
      emit()
      return updated
    },
  }
})

function useFixtureState(): ScheduleFixtureState {
  return useSyncExternalStore(harness.subscribe, harness.getState, harness.getState)
}

vi.mock("@/api/client", () => ({
  __esModule: true,
  default: {
    delete: harness.apiDelete,
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    interceptors: { response: { use: vi.fn() }, request: { use: vi.fn() } },
  },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => {
    const state = useFixtureState()
    return {
      user: state.authUser,
      loading: state.authLoading,
    }
  },
  AuthProvider: ({ children }: { children: ReactNode }) => children,
}))

vi.mock("@/hooks/useScheduleData", () => ({
  useScheduleData: () => {
    const state = useFixtureState()
    return {
      user: state.user,
      groups: [{ id: "group-1", name: "CS-101" }],
      selectedGroup: state.selectedGroup,
      setSelectedGroup: harness.setSelectedGroup,
      currentParity: state.currentParity,
      setCurrentParity: harness.setCurrentParity,
      schedule: state.schedule,
      rawSchedule: state.rawSchedule,
      isLoading: state.isLoading,
      isIdentityUnconfirmed: state.isIdentityUnconfirmed,
      isPrivateIdentityUnavailable: state.isPrivateIdentityUnavailable,
      error: state.error,
      refresh: harness.refresh,
      applyScheduleUpdate: harness.applyScheduleUpdate,
      weekdayConfigs: state.weekdayConfigs,
      weekdayBackend: state.weekdayBackend,
      weekdayLabels: state.weekdayLabels,
      weekdayShort: state.weekdayShort,
      getDayLabel: (day: string) => day,
      lessonTypeConfigs: state.lessonTypeConfigs,
      lessonTypeOptions: state.lessonTypeOptions,
      lessonTypeLabels: state.lessonTypeLabels,
      defaultLessonType: "lecture",
      getLessonTypeColor: () => "var(--badge-lec)",
      toBackendLessonType: (value?: string | null) => value ?? "lecture",
      todayIdx: state.todayIdx,
      hasToday: state.hasToday,
      nowTick: state.nowTick,
      todayLessons: [],
      currentLesson: null,
      nextLesson: null,
      conflictedIds: new Set<string>(),
      lessonDaysForMonth: () => new Set<number>(),
      timeLeftText: "",
      timeLeftShort: "",
      currentProgress: 0,
    }
  },
}))

vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => useFixtureState().isOnline,
}))

vi.mock("@/hooks/useMediaQuery", () => {
  function useMediaQueryMock(query: string): boolean {
    const state = useFixtureState()
    if (query.includes("prefers-reduced-motion")) return state.prefersReduced
    return state.isMobile
  }
  return { default: useMediaQueryMock }
})

vi.mock("@/hooks/useScheduleURLSync", () => ({
  useScheduleURLSync: vi.fn(),
}))

vi.mock("@/hooks/useLessonNotes", () => ({
  useLessonNotesMap: () => new Map<string, boolean>(),
}))

vi.mock("@/hooks/useScrollToElement", () => ({
  useScrollToElement: vi.fn(),
}))

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/components/motion/FadeSection", () => ({
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/components/schedule/ScheduleHeader", () => ({
  ScheduleHeader: ({ onOpenSettings }: { onOpenSettings?: () => void }) =>
    onOpenSettings ? (
      <button type="button" onClick={onOpenSettings}>
        Open settings
      </button>
    ) : null,
}))

vi.mock("@/components/schedule/ScheduleMiniCalendar", () => ({
  ScheduleMiniCalendar: () => <aside aria-label="Mini calendar" />,
}))

vi.mock("@/components/schedule/ScheduleDesktopTable", () => ({
  ScheduleDesktopTable: ({
    schedule,
    onDeleteLesson,
    getLessonTypeLabel,
  }: {
    schedule: Lesson[]
    onDeleteLesson: (id: string) => void
    getLessonTypeLabel: (value?: string | null, display?: string | null) => string
  }) => (
    <div data-testid="desktop-schedule">
      <h2>Desktop schedule</h2>
      <ul>
        {schedule.map((lesson) => (
          <li key={lesson.id}>
            <span>{lesson.subject ?? "Untitled"}</span>
            <span>{getLessonTypeLabel(lesson.lesson_type, lesson.lesson_type_display)}</span>
            <button type="button" onClick={() => onDeleteLesson(lesson.id)}>
              {`Delete ${lesson.subject ?? lesson.id}`}
            </button>
          </li>
        ))}
      </ul>
    </div>
  ),
}))

vi.mock("@/components/schedule/ScheduleMobileView", () => ({
  ScheduleMobileView: ({ schedule }: { schedule: Lesson[] }) => (
    <div data-testid="mobile-schedule">
      <h2>Mobile schedule</h2>
      <ul>
        {schedule.map((lesson) => (
          <li key={lesson.id}>{lesson.subject ?? "Untitled"}</li>
        ))}
      </ul>
    </div>
  ),
}))

import Schedule from "../Schedule"

function MountedSchedule({ timeZone = "Europe/Istanbul" }: { timeZone?: string }) {
  const { bootstrapPending } = useFixtureState()
  return (
    <LazyMotion features={domAnimation}>
      <CampusTimezoneProvider timeZone={timeZone}>
        <AuthBootstrapContext.Provider value={bootstrapPending}>
          <Schedule />
        </AuthBootstrapContext.Provider>
      </CampusTimezoneProvider>
    </LazyMotion>
  )
}

function getPoliteWeekStatus(): HTMLElement {
  const statusRegions = screen.getAllByRole("status")
  const match = statusRegions.find((el) => el.getAttribute("aria-live") === "polite")
  if (!match) throw new Error("Expected polite week/parity status region")
  return match
}

describe("Schedule page part 2", () => {
  beforeEach(() => {
    acceptBrowserSessionGeneration()
    harness.apiDelete.mockReset().mockResolvedValue({})
    harness.refresh.mockReset()
    harness.setSelectedGroup.mockReset()
    harness.setCurrentParity.mockReset()
    harness.reset(createInitialFixtureState())
    useScheduleUIStore.setState({
      weekOffset: 0,
      viewMode: "week",
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
    })
  })

  afterEach(async () => {
    cleanup()
    if (vi.isFakeTimers()) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50)
      })
      vi.useRealTimers()
    }
    vi.restoreAllMocks()
    useScheduleUIStore.setState({
      weekOffset: 0,
      viewMode: "week",
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
    })
  })

  it("sets the SEO document title, landmark region label, and exact week/parity announcements", () => {
    render(<MountedSchedule />)

    expect(document.title).toBe(`${enSchedule.title.default} | University Ecosystem`)
    expect(screen.getByRole("region", { name: enSchedule.title.default })).toBeInTheDocument()

    const weekStatus = getPoliteWeekStatus()
    expect(weekStatus.textContent).toBe(`${enSchedule.toolbar.thisWeek}. ${enSchedule.parity.odd}`)

    act(() => {
      useScheduleUIStore.getState().setWeekOffset(-2)
    })
    expect(weekStatus.textContent).toBe(`Week -2. ${enSchedule.parity.odd}`)

    act(() => {
      useScheduleUIStore.getState().setWeekOffset(2)
    })
    expect(weekStatus.textContent).toBe(`Week +2. ${enSchedule.parity.odd}`)
  })

  it("falls back to the raw parity value in the status announcement when the parity translation is absent", async () => {
    const partialI18n = createInstance()
    await partialI18n.init({
      lng: "en",
      fallbackLng: "en",
      defaultNS: "common",
      interpolation: { escapeValue: false },
      resources: {
        en: {
          common: enCommon,
          schedule: {
            title: enSchedule.title,
            toolbar: enSchedule.toolbar,
            parity: {
              all: enSchedule.parity.all,
              label: enSchedule.parity.label,
            },
            confirm: enSchedule.confirm,
            settings: enSchedule.settings,
            shortcuts: enSchedule.shortcuts,
            export: enSchedule.export,
          },
          navigation: {
            brandDescription: "Campus portal",
            socialDescription: "Campus portal",
          },
        },
      },
    })

    render(
      <I18nextProvider i18n={partialI18n}>
        <MountedSchedule />
      </I18nextProvider>
    )

    const weekStatus = getPoliteWeekStatus()
    expect(weekStatus.textContent).toBe(`${enSchedule.toolbar.thisWeek}. odd`)
  })

  it("enables keyboard shortcuts at rest and disables them while details, settings, or delete confirmation are open", async () => {
    harness.update({ prefersReduced: true })
    render(<MountedSchedule />)

    fireEvent.keyDown(document.body, { key: "?" })
    const shortcutsDialog = screen.getByRole("dialog", { name: enSchedule.shortcuts.title })
    expect(shortcutsDialog).toBeInTheDocument()
    fireEvent.click(within(shortcutsDialog).getByRole("button", { name: enCommon.buttons.close }))
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: enSchedule.shortcuts.title })
      ).not.toBeInTheDocument()
    })

    // Open lesson details via keyboard Enter on the first grid cell
    fireEvent.keyDown(document.body, { key: "Enter" })
    const detailsDialog = screen.getByRole("dialog", { name: "Linear Algebra" })
    expect(detailsDialog).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: "?" })
    expect(
      screen.queryByRole("dialog", { name: enSchedule.shortcuts.title })
    ).not.toBeInTheDocument()
    fireEvent.click(within(detailsDialog).getByRole("button", { name: enCommon.buttons.close }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Linear Algebra" })).not.toBeInTheDocument()
    })

    // Open schedule settings panel
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    const settingsDialog = screen.getByRole("dialog", { name: enSchedule.settings.title })
    expect(settingsDialog).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: "?" })
    expect(
      screen.queryByRole("dialog", { name: enSchedule.shortcuts.title })
    ).not.toBeInTheDocument()
    fireEvent.click(within(settingsDialog).getByRole("button", { name: enCommon.buttons.close }))
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: enSchedule.settings.title })
      ).not.toBeInTheDocument()
    })

    // Open delete confirmation dialog
    fireEvent.click(screen.getByRole("button", { name: "Delete Linear Algebra" }))
    const deleteDialog = screen.getByRole("alertdialog", { name: enSchedule.confirm.deleteTitle })
    expect(deleteDialog).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: "?" })
    expect(
      screen.queryByRole("dialog", { name: enSchedule.shortcuts.title })
    ).not.toBeInTheDocument()
    fireEvent.click(within(deleteDialog).getByRole("button", { name: enCommon.buttons.cancel }))
    await waitFor(() => {
      expect(
        screen.queryByRole("alertdialog", { name: enSchedule.confirm.deleteTitle })
      ).not.toBeInTheDocument()
    })
  })

  it("refreshes resolved lesson type labels when the lessonTypeLabels map changes", () => {
    render(<MountedSchedule />)

    expect(screen.getAllByText("Lecture")).toHaveLength(2)

    act(() => {
      harness.update({
        lessonTypeLabels: new Map([["lecture", "Colloquium"]]),
      })
    })

    expect(screen.getAllByText("Colloquium")).toHaveLength(2)
    expect(screen.queryByText("Lecture")).not.toBeInTheDocument()
  })

  it("uses the localized lesson fallback title in Google Calendar export when a lesson has no subject", () => {
    harness.update({
      schedule: [{ ...linearAlgebraLesson, subject: null }],
      rawSchedule: [{ ...linearAlgebraLesson, subject: null }],
    })
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)

    render(<MountedSchedule />)

    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    const settingsDialog = screen.getByRole("dialog", { name: enSchedule.settings.title })
    fireEvent.click(within(settingsDialog).getByRole("button", { name: enSchedule.toolbar.export }))
    fireEvent.click(
      within(settingsDialog).getByRole("menuitem", { name: enSchedule.export.googleCalendar })
    )

    expect(openSpy).toHaveBeenCalledTimes(1)
    const exportedUrl = openSpy.mock.calls[0]?.[0]
    if (typeof exportedUrl !== "string") throw new Error("Expected exported Google Calendar URL")
    const parsed = new URL(exportedUrl)
    expect(parsed.searchParams.get("text")).toBe(
      `${enSchedule.export.lessonFallback} (Ada Lovelace)`
    )
  })

  it("optimistically removes only the confirmed lesson, renders localized confirmation copy, and announces success", async () => {
    let resolveDelete!: () => void
    harness.apiDelete.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve
        })
    )

    render(<MountedSchedule />)

    fireEvent.click(screen.getByRole("button", { name: "Delete Linear Algebra" }))
    const dialog = screen.getByRole("alertdialog", { name: enSchedule.confirm.deleteTitle })
    expect(dialog).toHaveAccessibleDescription(enSchedule.confirm.deleteMessage)
    expect(
      within(dialog).getByRole("button", { name: enCommon.buttons.cancel })
    ).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole("button", { name: enSchedule.confirm.deleteConfirm }))

    expect(screen.queryByText("Linear Algebra")).not.toBeInTheDocument()
    expect(screen.getByText("Quantum Mechanics")).toBeInTheDocument()

    await act(async () => {
      resolveDelete()
    })

    await waitFor(() => {
      expect(
        screen
          .getAllByRole("status")
          .some((status) => status.textContent?.includes(enSchedule.snackbar.deleted))
      ).toBe(true)
    })
    expect(harness.refresh).toHaveBeenCalledTimes(1)
  })

  it("rolls back deletion and shows the localized error toast when offline", async () => {
    harness.update({ isOnline: false })
    render(<MountedSchedule />)

    fireEvent.click(screen.getByRole("button", { name: "Delete Linear Algebra" }))
    const dialog = screen.getByRole("alertdialog", { name: enSchedule.confirm.deleteTitle })
    fireEvent.click(within(dialog).getByRole("button", { name: enSchedule.confirm.deleteConfirm }))

    expect(await screen.findByRole("alert")).toHaveTextContent(enSchedule.snackbar.deleteError)
    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
    expect(screen.getByText("Quantum Mechanics")).toBeInTheDocument()
    expect(harness.apiDelete).not.toHaveBeenCalled()
  })

  it("rolls back deletion and shows the localized error toast when the delete request rejects", async () => {
    harness.apiDelete.mockRejectedValueOnce(new Error("server unavailable"))
    render(<MountedSchedule />)

    fireEvent.click(screen.getByRole("button", { name: "Delete Linear Algebra" }))
    const dialog = screen.getByRole("alertdialog", { name: enSchedule.confirm.deleteTitle })
    fireEvent.click(within(dialog).getByRole("button", { name: enSchedule.confirm.deleteConfirm }))

    expect(await screen.findByRole("alert")).toHaveTextContent(enSchedule.snackbar.deleteError)
    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
    expect(screen.getByText("Quantum Mechanics")).toBeInTheDocument()
  })

  it("shows the all-filtered banner only when lessons exist and filters hide every one of them", () => {
    useScheduleUIStore.setState({ showPastLessons: false })
    harness.update({
      schedule: [],
      rawSchedule: [],
      hasToday: true,
      todayIdx: 0,
      nowTick: new Date("2026-10-19T15:00:00Z"),
    })

    render(<MountedSchedule timeZone="UTC" />)

    expect(screen.queryByText(enSchedule.empty.allFiltered)).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enSchedule.empty.resetFilters })
    ).not.toBeInTheDocument()

    act(() => {
      harness.update({
        schedule: [linearAlgebraLesson],
        rawSchedule: [linearAlgebraLesson],
      })
    })

    expect(screen.getByText(enSchedule.empty.allFiltered)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enSchedule.empty.resetFilters })).toBeInTheDocument()
  })

  it("mounts lesson dialogs when actions are permitted and unmounts them while scoped actions are suppressed", () => {
    render(<MountedSchedule />)

    fireEvent.keyDown(document.body, { key: "Enter" })
    expect(screen.getByRole("dialog", { name: "Linear Algebra" })).toBeInTheDocument()

    act(() => {
      harness.update({ isIdentityUnconfirmed: true })
    })

    expect(screen.queryByRole("dialog", { name: "Linear Algebra" })).not.toBeInTheDocument()
  })

  it("resets page state when switching accounts directly, confirming an owner during pending bootstrap, or signing out from an account named null", () => {
    render(<MountedSchedule />)

    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(screen.getByRole("dialog", { name: enSchedule.settings.title })).toBeInTheDocument()

    // Direct account switch (account A -> account B) rekeys SchedulePageProvider and resets local UI state.
    act(() => {
      harness.update({
        authUser: { id: "account-b", role: "student" },
        user: { id: "account-b", role: "student" },
      })
    })
    expect(
      screen.queryByRole("dialog", { name: enSchedule.settings.title })
    ).not.toBeInTheDocument()

    cleanup()

    // Transition from unowned loading state to confirmed owner while bootstrap is still pending.
    harness.reset({
      ...createInitialFixtureState(),
      authUser: null,
      authLoading: true,
      bootstrapPending: true,
    })
    render(<MountedSchedule />)
    expect(screen.queryByRole("button", { name: "Open settings" })).not.toBeInTheDocument()

    act(() => {
      harness.update({
        authUser: { id: "account-c", role: "student" },
        authLoading: false,
        bootstrapPending: true,
      })
    })
    expect(screen.getByRole("button", { name: "Open settings" })).toBeEnabled()

    cleanup()

    // An account whose confirmed id is literally "null" must remain distinct from the unowned key on sign-out.
    harness.reset({
      ...createInitialFixtureState(),
      authUser: { id: "null", role: "student" },
      authLoading: false,
      bootstrapPending: false,
    })
    render(<MountedSchedule />)
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }))
    expect(screen.getByRole("dialog", { name: enSchedule.settings.title })).toBeInTheDocument()

    act(() => {
      harness.update({
        authUser: null,
        authLoading: false,
      })
    })
    expect(
      screen.queryByRole("dialog", { name: enSchedule.settings.title })
    ).not.toBeInTheDocument()
  })
})
