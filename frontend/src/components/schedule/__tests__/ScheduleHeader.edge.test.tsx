import { fireEvent, render, screen } from "@testing-library/react"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { ScheduleHeader } from "@/components/schedule/ScheduleHeader"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { User } from "@/types/User"

function createLazyI18n(requestedNamespaces: string[] = []) {
  const bundles: Record<string, Record<string, Record<string, unknown>>> = {
    en: {
      schedule: enSchedule as Record<string, unknown>,
      common: enCommon as Record<string, unknown>,
    },
  }
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      requestedNamespaces.push(namespace)
      const resource = bundles[language]?.[namespace]
      if (resource) {
        callback(null, resource)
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

function makeUser(role: User["role"]): User {
  return {
    id: "u1",
    email: "user@university.edu",
    full_name: "Test User",
    is_active: true,
    role,
  }
}

function makeLesson(overrides: Partial<Lesson> = {}): Lesson {
  return {
    id: "l1",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
    teacher: "Dr. Ivanova",
    room: "A-101",
    lesson_type: "lecture",
    ...overrides,
  }
}

const baseProps = {
  user: makeUser("student"),
  groups: [{ id: "g1", name: "CS-2024" }],
  selectedGroup: "g1" as string | null,
  setSelectedGroup: vi.fn(),
  currentLesson: null as Lesson | null,
  nextLesson: null as Lesson | null,
  timeLeftText: "",
  timeLeftShort: "",
  currentProgress: 0,
  todayLessons: [makeLesson()],
  nowTick: new Date("2026-06-15T10:00:00"),
  onOpenSettings: vi.fn(),
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ScheduleHeader edge behaviors", () => {
  it("loads the schedule namespace lazily and renders localized heading and status labels", () => {
    const requestedNamespaces: string[] = []
    const i18n = createLazyI18n(requestedNamespaces)
    render(
      <I18nextProvider i18n={i18n}>
        <ScheduleHeader
          {...baseProps}
          currentLesson={makeLesson({ subject: "Algorithms" })}
          currentProgress={50}
        />
      </I18nextProvider>
    )

    expect(requestedNamespaces).toContain("schedule")
    expect(requestedNamespaces).not.toContain("")
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("My schedule")
    expect(screen.getByText("Group CS-2024")).toBeInTheDocument()
    expect(screen.getByText("Now")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument()
  })

  it("renders teacher and room icons for the current lesson only when those fields are present", () => {
    const i18n = createLazyI18n()
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ScheduleHeader
          {...baseProps}
          currentLesson={makeLesson({ teacher: "Dr. Ivanova", room: "A-101" })}
        />
      </I18nextProvider>
    )

    const populatedRow = screen.getByText("09:00–10:30").parentElement!
    expect(populatedRow.querySelectorAll("svg")).toHaveLength(3)
    expect(screen.getByText("Dr. Ivanova").closest("span")?.querySelector("svg")).not.toBeNull()
    expect(screen.getByText("A-101").closest("span")?.querySelector("svg")).not.toBeNull()

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleHeader {...baseProps} currentLesson={makeLesson({ teacher: "", room: "" })} />
      </I18nextProvider>
    )

    const sparseRow = screen.getByText("09:00–10:30").parentElement!
    expect(sparseRow.querySelectorAll("svg")).toHaveLength(1)
  })

  it("renders teacher and room icons for the next lesson only when those fields are present", () => {
    const i18n = createLazyI18n()
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ScheduleHeader
          {...baseProps}
          nextLesson={makeLesson({
            start_time: "15:00",
            end_time: "16:30",
            teacher: "Prof. Smirnov",
            room: "B-202",
          })}
        />
      </I18nextProvider>
    )

    const populatedRow = screen.getByText("15:00–16:30").parentElement!
    expect(populatedRow.querySelectorAll("svg")).toHaveLength(3)
    expect(screen.getByText("Prof. Smirnov").closest("span")?.querySelector("svg")).not.toBeNull()
    expect(screen.getByText("B-202").closest("span")?.querySelector("svg")).not.toBeNull()

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleHeader
          {...baseProps}
          nextLesson={makeLesson({
            start_time: "15:00",
            end_time: "16:30",
            teacher: "",
            room: "",
          })}
        />
      </I18nextProvider>
    )

    const sparseRow = screen.getByText("15:00–16:30").parentElement!
    expect(sparseRow.querySelectorAll("svg")).toHaveLength(1)
  })

  it("matches an empty-id group option when selectedGroup is null", () => {
    const i18n = createLazyI18n()
    render(
      <I18nextProvider i18n={i18n}>
        <ScheduleHeader
          {...baseProps}
          user={makeUser("teacher")}
          groups={[
            { id: "", name: "All groups" },
            { id: "g1", name: "CS-2024" },
          ]}
          selectedGroup={null}
        />
      </I18nextProvider>
    )

    const combobox = screen.getByRole("combobox")
    expect(combobox).toHaveTextContent("All groups")

    fireEvent.click(combobox)
    expect(screen.getByRole("option", { name: "All groups" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
  })
})
