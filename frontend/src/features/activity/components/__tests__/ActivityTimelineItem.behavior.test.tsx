import { render } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"

import type { TimelineEntry } from "../../types"
import { ActivityTimelineItem } from "../ActivityTimelineItem"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

const STATUS_LABELS = { present: "registered", late: "late", absent: "not registered" } as const

function renderItem(entry: TimelineEntry, requestedNamespaces?: string[], staggerIndex = 0) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <ActivityTimelineItem
        entry={entry}
        formatDate={(date) => `on ${date}`}
        attendanceStatusLabel={(status) => STATUS_LABELS[status]}
        staggerIndex={staggerIndex}
      />
    </I18nextProvider>
  )
  const article = view.getByRole("article")
  return {
    ...view,
    article,
    dot: article.querySelector<HTMLElement>(".activity-timeline-dot")!,
    screenReaderLabel: article.querySelector(".sr-only")!.textContent,
    paragraphs: Array.from(article.querySelectorAll("p")).map((node) => node.textContent),
    icon: article.querySelector("svg")!,
  }
}

describe("ActivityTimelineItem", () => {
  it.each([
    { status: "present", color: "var(--activity-present-accent)" },
    { status: "late", color: "var(--activity-late-accent)" },
    { status: "absent", color: "var(--activity-absent-accent)" },
  ] as const)(
    "shows a $status registration with its status label and colour",
    ({ status, color }) => {
      const { dot, screenReaderLabel, paragraphs, icon, article } = renderItem({
        type: "attendance",
        date: "2026-06-01",
        course: "Math",
        status,
      })

      expect(paragraphs).toEqual([`Math \u2014 ${STATUS_LABELS[status]}`, "on 2026-06-01"])
      expect(screenReaderLabel).toBe(STATUS_LABELS[status])
      expect(dot.style.backgroundColor).toBe(color)
      expect(article.querySelector<HTMLElement>("span.mt-0\\.5")!.style.color).toBe(color)
      expect(icon).toHaveClass("lucide-calendar-check")
    }
  )

  it("names an unnamed event after the generic event label", () => {
    const { paragraphs } = renderItem({ type: "attendance", date: "2026-06-01", status: "late" })
    expect(paragraphs).toEqual(["Event \u2014 late", "on 2026-06-01"])
  })

  it("shows a grade out of its maximum, or alone when there is none", () => {
    const withMax = renderItem({
      type: "grade",
      date: "2026-06-02",
      course: "Math",
      score: 4,
      max: 5,
    })
    expect(withMax.paragraphs).toEqual(["Math \u2014 4/5", "on 2026-06-02"])
    expect(withMax.screenReaderLabel).toBe("Grade")
    expect(withMax.dot.style.backgroundColor).toBe("var(--activity-grade-accent)")
    expect(withMax.icon).toHaveClass("lucide-graduation-cap")
    withMax.unmount()

    const withoutMax = renderItem({
      type: "grade",
      date: "2026-06-03",
      course: "Physics",
      score: 3,
    })
    expect(withoutMax.paragraphs).toEqual(["Physics \u2014 3", "on 2026-06-03"])
    withoutMax.unmount()

    const zeroMax = renderItem({
      type: "grade",
      date: "2026-06-04",
      course: "Art",
      score: 3,
      max: 0,
    })
    expect(zeroMax.paragraphs).toEqual(["Art \u2014 3", "on 2026-06-04"])
    zeroMax.unmount()

    // The server may send a mark that is not a number: it is shown as it is.
    const letter = renderItem({
      type: "grade",
      date: "2026-06-05",
      course: "Music",
      score: "A" as unknown as number,
    })
    expect(letter.paragraphs).toEqual(["Music \u2014 A", "on 2026-06-05"])
    letter.unmount()

    // Numeric scores are formatted to at most two decimals.
    const rounded = renderItem({
      type: "grade",
      date: "2026-06-06",
      course: "Chemistry",
      score: 4.567,
    })
    expect(rounded.paragraphs).toEqual(["Chemistry \u2014 4.57", "on 2026-06-06"])
  })

  it("shows a participation with its role underneath when it has one", () => {
    const withRole = renderItem({
      type: "participation",
      date: "2026-06-04",
      title: "Workshop",
      role: "mentor",
    })
    expect(withRole.paragraphs).toEqual(["Workshop", "mentor", "on 2026-06-04"])
    expect(withRole.screenReaderLabel).toBe("Participation")
    expect(withRole.dot.style.backgroundColor).toBe("var(--activity-participation-accent)")
    expect(withRole.icon).toHaveClass("lucide-award")
    withRole.unmount()

    const withoutRole = renderItem({
      type: "participation",
      date: "2026-06-05",
      title: "Open day",
    })
    expect(withoutRole.paragraphs).toEqual(["Open day", "on 2026-06-05"])
  })

  it("shows no role line for an empty role", () => {
    const { paragraphs } = renderItem({
      type: "participation",
      date: "2026-06-05",
      title: "Open day",
      role: "",
    })
    expect(paragraphs).toEqual(["Open day", "on 2026-06-05"])
  })

  it("passes its position to the stagger animation", () => {
    const { article } = renderItem(
      { type: "participation", date: "2026-06-05", title: "Open day" },
      undefined,
      7
    )
    expect(article.style.getPropertyValue("--stagger-index")).toBe("7")
  })

  it("loads the activity namespace for its texts", () => {
    const requested: string[] = []
    renderItem({ type: "grade", date: "2026-06-02", course: "Math", score: 4 }, requested)
    expect(requested).toContain("activity")
  })
})
