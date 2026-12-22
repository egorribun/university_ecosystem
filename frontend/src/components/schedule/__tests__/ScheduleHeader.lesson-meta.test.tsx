import { render, screen } from "@testing-library/react"
import { createInstance } from "i18next"
import type { ComponentProps } from "react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { ScheduleHeader } from "@/components/schedule/ScheduleHeader"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { testUser } from "@/tests/mocks/handlers"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

type HeaderProps = ComponentProps<typeof ScheduleHeader>

const lesson: Lesson = {
  id: "lesson-1",
  weekday: "monday",
  parity: "both",
  start_time: "11:00:00",
  end_time: "12:30:00",
  subject: "Linear Algebra",
  teacher: "Dr. Ivanova",
  room: "A-101",
  lesson_type: "lecture",
}

async function renderHeader(props: Partial<HeaderProps>) {
  const i18n = createInstance()
  await i18n.init({
    lng: "en",
    resources: { en: { schedule: enSchedule, common: enCommon } },
    interpolation: { escapeValue: false },
  })
  return render(
    <I18nextProvider i18n={i18n}>
      <ScheduleHeader
        user={testUser}
        groups={[{ id: "g1", name: "CS-2024" }]}
        selectedGroup="g1"
        setSelectedGroup={vi.fn()}
        currentLesson={null}
        nextLesson={null}
        timeLeftText=""
        timeLeftShort=""
        currentProgress={0}
        todayLessons={[lesson]}
        nowTick={new Date("2026-06-15T10:45:00")}
        {...props}
      />
    </I18nextProvider>
  )
}

const decorativeIcons = (root: ParentNode) => root.querySelectorAll("svg[aria-hidden='true']")

const props = (which: "current" | "next", shown: Lesson): Partial<HeaderProps> =>
  which === "current" ? { currentLesson: shown } : { nextLesson: shown }

describe.each(["current", "next"] as const)("ScheduleHeader %s lesson details", (which) => {
  it("shows an icon beside the teacher, the room and the time", async () => {
    await renderHeader(props(which, lesson))

    for (const text of ["Dr. Ivanova", "A-101", /11:00.12:30/]) {
      expect(screen.getByText(text).querySelector("svg[aria-hidden='true']")).not.toBeNull()
    }
  })

  it("leaves out the teacher and room icons when the lesson has neither", async () => {
    const complete = await renderHeader(props(which, lesson))
    const withMeta = decorativeIcons(complete.container).length
    complete.unmount()

    const bare = await renderHeader(
      props(which, { ...lesson, teacher: undefined, room: undefined })
    )

    // Only the teacher's and the room's icons go; the time keeps its own.
    expect(decorativeIcons(bare.container)).toHaveLength(withMeta - 2)
  })
})
