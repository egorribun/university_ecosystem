import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"

import type { AttendanceStats, GradeStats, ParticipationStats } from "../../types"
import { ActivityMotivation } from "../ActivityMotivation"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

type Props = React.ComponentProps<typeof ActivityMotivation>

const attendance = (percent: number, streakDays?: number): AttendanceStats => ({
  percent,
  present: 0,
  total: 0,
  trend: 0,
  periodLabel: "30 days",
  periodKey: "30d",
  recent: [],
  streakDays,
})

const grades = (trend: number): GradeStats => ({ average: 4, scale: "5", trend, recent: [] })
const participation = (events: number): ParticipationStats => ({ events, trend: 0, recent: [] })

function renderMotivation(props: Props, requestedNamespaces?: string[]) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const wrap = (next: Props) => (
    <I18nextProvider i18n={i18n}>
      <ActivityMotivation {...next} />
    </I18nextProvider>
  )
  const view = render(wrap(props))
  return { ...view, rerenderMotivation: (next: Props) => view.rerender(wrap(next)) }
}

describe("ActivityMotivation", () => {
  it("encourages as a paragraph in a polite live region", () => {
    const { container } = renderMotivation({
      hasInitiallyLoaded: true,
      attendance: attendance(96),
    })

    const message = screen.getByText("Excellent registration activity! Keep it up!")
    expect(message.tagName).toBe("P")
    expect(container.firstElementChild).toHaveAttribute("aria-live", "polite")
  })

  it("announces the streak with its own label, from three consecutive days", () => {
    renderMotivation({ hasInitiallyLoaded: true, attendance: attendance(10, 7) })

    const badge = screen.getByLabelText("Consecutive days of registered events")
    expect(badge).toHaveTextContent("7 days streak")
  })

  it("shows no streak badge below three days", () => {
    renderMotivation({ hasInitiallyLoaded: true, attendance: attendance(10, 2) })
    expect(screen.queryByLabelText("Consecutive days of registered events")).toBeNull()
  })

  it("picks the message for the changed figures when they change", () => {
    const { rerenderMotivation } = renderMotivation({
      hasInitiallyLoaded: true,
      attendance: attendance(10),
    })
    expect(screen.getByText("Every day counts. Keep moving forward!")).toBeInTheDocument()

    rerenderMotivation({ hasInitiallyLoaded: true, attendance: attendance(85) })
    expect(screen.getByText("Good progress! A little more consistency.")).toBeInTheDocument()

    rerenderMotivation({ hasInitiallyLoaded: true, attendance: attendance(10), grades: grades(1) })
    expect(screen.getByText("Your grades are improving!")).toBeInTheDocument()

    rerenderMotivation({
      hasInitiallyLoaded: true,
      attendance: attendance(10),
      grades: grades(0),
      participation: participation(5),
    })
    expect(screen.getByText("Very active community member!")).toBeInTheDocument()

    rerenderMotivation({
      hasInitiallyLoaded: true,
      attendance: attendance(10),
      grades: grades(0),
      participation: participation(4),
    })
    expect(screen.getByText("Every day counts. Keep moving forward!")).toBeInTheDocument()
  })

  it("loads the activity namespace for its messages", () => {
    const requested: string[] = []
    renderMotivation({ hasInitiallyLoaded: true }, requested)
    expect(requested).toContain("activity")
  })

  it("stays empty until the first load has finished and then speaks", () => {
    const { container, rerenderMotivation } = renderMotivation({ hasInitiallyLoaded: false })
    expect(container).toBeEmptyDOMElement()

    rerenderMotivation({ hasInitiallyLoaded: true })
    expect(screen.getByText("Every day counts. Keep moving forward!")).toBeInTheDocument()
  })
})
