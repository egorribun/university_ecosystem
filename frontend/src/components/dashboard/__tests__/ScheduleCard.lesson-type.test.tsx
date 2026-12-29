import { render, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import i18n from "@/i18n/config"
import type { DashboardLesson } from "@/hooks/useDashboardSchedule"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const scheduleState = vi.hoisted(() => ({ data: [] as unknown[] }))

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, ...props }: { children?: ReactNode; to?: unknown }) => (
    <a href={typeof to === "string" ? to : "/schedule"} {...props}>
      {children}
    </a>
  ),
  useRouter: () => ({ preloadRoute: vi.fn().mockResolvedValue(undefined) }),
}))

vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => ({
    data: scheduleState.data,
    isLoading: false,
    isFetching: false,
    isError: false,
  }),
}))

import { ScheduleCard } from "../ScheduleCard"

// Tuesday, 1 December 2026 at 20:00 — after every seeded lesson ends, so no
// row carries a "Now"/"Next" status badge before its lesson-type badge.
const NOW = new Date(2026, 11, 1, 20, 0)

const lesson = (
  id: string,
  lessonType: string,
  start: string,
  display?: string
): DashboardLesson => ({
  id,
  subject: `Subject ${id}`,
  teacher: "Teacher",
  room: "Б-201",
  lesson_type: lessonType,
  ...(display === undefined ? {} : { lesson_type_display: display }),
  weekday: "tuesday",
  start_time: start,
  end_time: `${start.slice(0, 2)}:50`,
  parity: "both",
})

const renderLessonTypes = async (language: "ru" | "en") => {
  await i18n.changeLanguage(language)
  scheduleState.data = [
    lesson("1", "lecture", "09:00"),
    lesson("2", "practice", "10:00"),
    lesson("3", "Лабораторная", "11:00"),
    lesson("4", "consultation", "12:00", "Консультация"),
    lesson("5", "Семинар", "13:00", "Семинар"),
    lesson("6", "colloquium", "14:00", "Коллоквиум"),
    lesson("7", "colloquium", "15:00", " "),
  ]
  render(<ScheduleCard time={NOW} userRole="student" userGroupId="group-1" />)
  return within(screen.getByRole("list"))
    .getAllByRole("listitem")
    .map((item) => item.querySelector(".text-sm span")?.textContent)
}

// setupTests unmounts every tree before it restores the English locale.
afterEach(() => {
  scheduleState.data = []
})

describe("ScheduleCard lesson types", () => {
  it("localizes backend lesson-type values with the schedule labels in Russian", async () => {
    expect(await renderLessonTypes("ru")).toEqual([
      "Лекция",
      "Практика",
      "Лабораторная",
      "Консультация",
      "Семинар",
      // A type the schedule does not list reads as the server names it, and
      // without that name its stored value stays visible.
      "Коллоквиум",
      "colloquium",
    ])
    expect(screen.queryByText("lecture")).not.toBeInTheDocument()
    expect(screen.queryByText("practice")).not.toBeInTheDocument()
  })

  it("uses the same practice wording as the schedule in English", async () => {
    expect(await renderLessonTypes("en")).toEqual([
      "Lecture",
      "Practice",
      "Lab",
      "Consultation",
      "Seminar",
      "Коллоквиум",
      "colloquium",
    ])
  })

  it("sets the lesson-type chips at the small badge size, like the events card's location chip", async () => {
    await renderLessonTypes("en")
    const chip = screen.getByText("Lecture").parentElement!
    expect(chip).toHaveClass("min-h-7", "text-(length:--fs-badge-sm)")
    expectBaseUtility(chip, "font-size", "var(--fs-badge-sm)")
    // The lesson meta beside it keeps the row's 14px.
    expectBaseUtility(chip.parentElement!, "font-size", "var(--text-sm)")
  })

  it("displays only the teacher when room is missing", async () => {
    await i18n.changeLanguage("en")
    scheduleState.data = [
      {
        ...lesson("1", "lecture", "09:00"),
        room: null,
        teacher: "Ivanov",
      },
    ]
    render(<ScheduleCard time={NOW} userRole="student" userGroupId="group-1" />)
    const item = within(screen.getByRole("list")).getByRole("listitem")
    expect(item).toHaveTextContent("Ivanov")
    expect(item.textContent).not.toContain(" · ")
    expect(item.textContent).not.toContain("Room")
    expect(item.textContent).not.toContain("ауд.")
  })

  it("displays only the room without a leading separator when teacher is missing", async () => {
    await i18n.changeLanguage("en")
    scheduleState.data = [
      {
        ...lesson("1", "lecture", "09:00"),
        teacher: null,
        room: "305",
      },
    ]
    render(<ScheduleCard time={NOW} userRole="student" userGroupId="group-1" />)
    const item = within(screen.getByRole("list")).getByRole("listitem")
    expect(item).toHaveTextContent("Room 305")
    expect(item.textContent).not.toContain(" · ")
  })

  it("omits the metadata row when both teacher and room are missing", async () => {
    await i18n.changeLanguage("en")
    scheduleState.data = [
      {
        ...lesson("1", "lecture", "09:00"),
        teacher: null,
        room: null,
      },
    ]
    render(<ScheduleCard time={NOW} userRole="student" userGroupId="group-1" />)
    const item = within(screen.getByRole("list")).getByRole("listitem")
    expect(item.querySelector(".opacity-heavy")).toBeNull()
    expect(item.textContent).not.toContain(" · ")
    expect(item.textContent).not.toContain("Room")
    expect(item.textContent).not.toContain("ауд.")
  })
})
