import { render, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { GradeStats } from "../../types"
import { GradesCard } from "../GradesCard"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

// TrendChip loads the activity namespace itself, which would hide a card that forgot to.
vi.mock("../TrendChip", () => ({
  default: ({ value, unit }: { value?: number; unit?: string }) => (
    <span data-testid="trend-chip" data-unit={unit}>
      {String(value)}
    </span>
  ),
}))

beforeEach(() => {
  mockReducedMotionMatchMedia()
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderCard(grades?: GradeStats | null, requestedNamespaces?: string[]) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <GradesCard grades={grades} hasInitiallyLoaded ringSize={80} />
    </I18nextProvider>
  )
  const group = view.getByRole("group", { name: "Grade statistics" })
  return { ...view, group, ring: within(group).getByRole("img") }
}

const stats = (scale: GradeStats["scale"], average: number): GradeStats => ({
  average,
  scale,
  trend: 0,
  recent: [],
})

describe("GradesCard", () => {
  it("shows a grade point average with two decimals out of four", () => {
    const { group, ring } = renderCard(stats("gpa", 3.5))

    expect(within(group).getByText("GPA 3.50")).toBeInTheDocument()
    expect(ring.nextElementSibling).toHaveTextContent("3.50/ 4.0")
    expect(ring).toHaveAccessibleName("Grade gauge showing 3.5 out of 4")
  })

  it("shows a five-point average with one decimal", () => {
    const { group, ring } = renderCard(stats("5", 4))

    expect(within(group).getByText("4.0/5")).toBeInTheDocument()
    expect(ring.nextElementSibling).toHaveTextContent("4.0/ 5")
    expect(ring).toHaveAccessibleName("Grade gauge showing 4.0 out of 5")
  })

  it("shows a hundred-point average rounded to a whole number", () => {
    const { group, ring } = renderCard(stats("100", 87.6))

    expect(within(group).getByText("88/100")).toBeInTheDocument()
    expect(ring.nextElementSibling).toHaveTextContent("88/ 100")
    expect(ring).toHaveAccessibleName("Grade gauge showing 87.6 out of 100")
  })

  it("falls back to a whole number out of five before any grades arrive", () => {
    const { group, ring } = renderCard(null)

    expect(within(group).getByText("0/5")).toBeInTheDocument()
    expect(ring.nextElementSibling).toHaveTextContent("0/ 5")
    expect(ring).toHaveAccessibleName("Grade gauge showing 0.0 out of 5")
  })

  it("fills the ring to the share of the scale maximum", () => {
    const gpa = renderCard(stats("gpa", 3))
    // three quarters of a four-point scale
    const circles = gpa.ring.querySelectorAll("circle")
    const circumference = Number(circles[1]!.getAttribute("stroke-dasharray"))
    expect(Number(circles[1]!.getAttribute("stroke-dashoffset"))).toBeCloseTo(
      circumference * 0.25,
      6
    )
    gpa.unmount()

    const hundred = renderCard(stats("100", 50))
    const hundredCircles = hundred.ring.querySelectorAll("circle")
    expect(Number(hundredCircles[1]!.getAttribute("stroke-dashoffset"))).toBeCloseTo(
      Number(hundredCircles[1]!.getAttribute("stroke-dasharray")) * 0.5,
      6
    )
  })

  it("passes the change in points to the trend chip", () => {
    const { group } = renderCard({ ...stats("5", 4), trend: 0.3 })

    const chip = within(group).getByTestId("trend-chip")
    expect(chip).toHaveTextContent("0.3")
    expect(chip).toHaveAttribute("data-unit", "points")
  })

  it("titles the card from the activity namespace", () => {
    const requested: string[] = []
    const { group } = renderCard(stats("5", 4.5), requested)

    expect(requested).toContain("activity")
    expect(within(group).getByText("Performance")).toBeInTheDocument()
    expect(within(group).getByText("Average score for the period")).toBeInTheDocument()
  })
})
