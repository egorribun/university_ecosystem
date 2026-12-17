import { type ComponentProps } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enSchedule from "@/i18n/locales/en/schedule.json"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import type { Lesson } from "@/components/schedule/scheduleUtils"

type Props = ComponentProps<typeof ScheduleMobileView>

function createLazyI18n(requestedNamespaces: string[] = []) {
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      requestedNamespaces.push(namespace)
      if (language === "en" && namespace === "schedule") {
        callback(null, enSchedule as Record<string, unknown>)
      } else {
        callback(new Error(`Missing namespace ${language}/${namespace}`), false)
      }
    },
  }
  const instance = i18next.createInstance()
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: false,
      ns: [],
      defaultNS: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

function stubReducedMotion(reduced: boolean) {
  const original = window.matchMedia
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: reduced && query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  })
  return () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: original,
    })
  }
}

const LESSONS: Lesson[] = [
  {
    id: "l1",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
  },
]

const baseProps: Props = {
  schedule: LESSONS,
  weekdayBackend: ["monday", "tuesday", "wednesday"],
  weekdayLabels: ["Monday", "Tuesday", "Wednesday"],
  weekdayShort: ["Mon", "Tue", "Wed"],
  hasToday: true,
  todayIdx: 0,
  getDayLabel: (day: string) => day,
  rawSchedule: LESSONS,
  refresh: vi.fn(),
  user: null,
  conflictedIds: new Set<string>(),
  isOnline: true,
  onDeleteLesson: vi.fn(),
  getLessonTypeColor: () => "#6366f1",
  getLessonTypeLabel: (value?: string | null) => value ?? "Lesson",
  currentLesson: null,
  currentProgress: 0,
  notesMap: new Map<string, boolean>(),
}

afterEach(() => {
  act(() => useScheduleUIStore.setState({ weekOffset: 0, hiddenWeekdays: [] }))
  vi.restoreAllMocks()
})

describe("ScheduleMobileView edge behaviors", () => {
  it("loads schedule translations lazily for the tablist label and all-hidden status", () => {
    const requestedNamespaces: string[] = []
    const i18n = createLazyI18n(requestedNamespaces)
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView {...baseProps} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(requestedNamespaces).toContain("schedule")
    expect(requestedNamespaces).not.toContain("")
    expect(screen.getByRole("tablist", { name: "Schedule" })).toBeInTheDocument()

    act(() => useScheduleUIStore.getState().setHiddenWeekdays([0, 1, 2]))
    expect(screen.getByRole("status")).toHaveTextContent(
      "All lessons are hidden by current filters"
    )
  })

  it("queries prefers-reduced-motion accurately for day-tab scroll behavior", () => {
    const i18n = createLazyI18n()
    const scrollCalls: Array<{ id: string; arg: unknown }> = []
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
        scrollCalls.push({ id: this.id, arg })
      })

    const restoreReduced = stubReducedMotion(true)
    try {
      const { unmount } = render(
        <I18nextProvider i18n={i18n}>
          <SchedulePageProvider>
            <ScheduleMobileView {...baseProps} />
          </SchedulePageProvider>
        </I18nextProvider>
      )

      expect(scrollCalls).toContainEqual({
        id: "day-tab-monday",
        arg: { behavior: "instant", block: "nearest", inline: "nearest" },
      })
      expect(scrollCalls.some((entry) => entry.id === "day-panel-monday")).toBe(false)

      unmount()
    } finally {
      restoreReduced()
    }

    scrollCalls.length = 0
    const restoreStandard = stubReducedMotion(false)
    try {
      render(
        <I18nextProvider i18n={i18n}>
          <SchedulePageProvider>
            <ScheduleMobileView {...baseProps} />
          </SchedulePageProvider>
        </I18nextProvider>
      )

      expect(scrollCalls).toContainEqual({
        id: "day-tab-monday",
        arg: { behavior: "smooth", block: "nearest", inline: "nearest" },
      })
    } finally {
      restoreStandard()
      scrollSpy.mockRestore()
    }
  })

  it("selects the first weekday on initial mount when hasToday is false even if todayIdx is non-negative", () => {
    const i18n = createLazyI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView {...baseProps} hasToday={false} todayIdx={2} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("tab", { name: /Mon/ })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tab", { name: /Wed/ })).toHaveAttribute("aria-selected", "false")
  })

  it("ignores arrow key presses on the tablist when focus is outside day tabs", () => {
    const i18n = createLazyI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <button type="button">Outside control</button>
          <ScheduleMobileView {...baseProps} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    const outside = screen.getByRole("button", { name: "Outside control" })
    outside.focus()
    fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" })

    expect(outside).toHaveFocus()
  })

  it("omits the filtered-empty status banner when weekdayBackend is empty", () => {
    const i18n = createLazyI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView
            {...baseProps}
            schedule={[]}
            rawSchedule={[]}
            weekdayBackend={[]}
            weekdayLabels={[]}
            weekdayShort={[]}
            hasToday={false}
            todayIdx={-1}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })
})
