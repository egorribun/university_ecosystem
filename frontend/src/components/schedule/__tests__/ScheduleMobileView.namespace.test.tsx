import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/components/schedule/DayColumn", () => ({ DayColumn: () => null }))

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"

describe("ScheduleMobileView translations", () => {
  it("requests the schedule namespace on its own and labels the day tabs from it", () => {
    const requestedNamespaces: string[] = []
    const i18n = createLazyI18n({ en: { schedule: enSchedule } }, { requestedNamespaces })

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView
            schedule={[]}
            weekdayBackend={["monday", "tuesday"]}
            weekdayLabels={["Monday", "Tuesday"]}
            weekdayShort={["Mon", "Tue"]}
            hasToday
            todayIdx={0}
            getDayLabel={(day) => day}
            rawSchedule={[]}
            refresh={vi.fn()}
            user={null}
            conflictedIds={new Set()}
            isOnline
            onDeleteLesson={vi.fn()}
            getLessonTypeColor={() => ""}
            getLessonTypeLabel={(value) => value ?? ""}
            currentLesson={null}
            currentProgress={0}
            notesMap={new Map()}
            todayComplete={false}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("tablist", { name: "Schedule" })).toBeInTheDocument()
    expect(requestedNamespaces).toContain("schedule")
  })
})
