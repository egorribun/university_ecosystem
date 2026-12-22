import { render, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ParticipationStats } from "../../types"
import { ParticipationCard } from "../ParticipationCard"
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

function renderCard(participation?: ParticipationStats | null, requestedNamespaces?: string[]) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <ParticipationCard
        participation={participation}
        hasInitiallyLoaded
        separator=" · "
        ringSize={80}
      />
    </I18nextProvider>
  )
  const group = view.getByRole("group", { name: "Participation statistics" })
  const ring = within(group).getByRole("img")
  const circles = ring.querySelectorAll("circle")
  const progress = circles[1]!
  const drawn =
    1 -
    Number(progress.getAttribute("stroke-dashoffset")) /
      Number(progress.getAttribute("stroke-dasharray"))
  return { ...view, group, ring, drawn }
}

const stats = (overrides: Partial<ParticipationStats> = {}): ParticipationStats => ({
  events: 4,
  trend: 0,
  recent: [],
  ...overrides,
})

describe("ParticipationCard", () => {
  it("shows the number of events, the hours and the clubs", () => {
    const { group, ring } = renderCard(stats({ events: 4, hours: 12, groups: 2 }))

    expect(within(group).getByText("4 events")).toBeInTheDocument()
    expect(within(group).getByText("12 h · 2 clubs")).toBeInTheDocument()
    expect(ring).toHaveAccessibleName("Participation count showing 4 events")
  })

  it("lists only the figures that are known", () => {
    const onlyHours = renderCard(stats({ hours: 3 }))
    expect(onlyHours.group.querySelector("p.text-sm:not(.font-medium)")!.textContent).toBe("3 h")
    onlyHours.unmount()

    const onlyGroups = renderCard(stats({ groups: 1 }))
    expect(onlyGroups.group.querySelector("p.text-sm:not(.font-medium)")!.textContent).toBe(
      "1 club"
    )
    onlyGroups.unmount()

    const neither = renderCard(stats())
    expect(neither.group.querySelector("p.text-sm:not(.font-medium)")!.textContent).toBe("")
  })

  it("counts a single event in the singular", () => {
    const { group } = renderCard(stats({ events: 1 }))
    expect(within(group).getByText("1 event")).toBeInTheDocument()
  })

  it("rounds the event count it counts up to", () => {
    const { group } = renderCard(stats({ events: 2.6 }))
    expect(within(group).getByText("3 events")).toBeInTheDocument()
  })

  it("fills the ring towards the goal, ten events by default", () => {
    expect(renderCard(stats({ events: 5 })).drawn).toBeCloseTo(0.5, 6)
  })

  it("fills the ring towards a custom goal", () => {
    expect(renderCard(stats({ events: 5, goal: 20 })).drawn).toBeCloseTo(0.25, 6)
  })

  it("shows an empty card before any participation is known", () => {
    const { group, ring, drawn } = renderCard(null)

    expect(within(group).getByText("0 events")).toBeInTheDocument()
    expect(ring).toHaveAccessibleName("Participation count showing 0 events")
    expect(drawn).toBe(0)
  })

  it("passes the change in events to the trend chip", () => {
    const { group } = renderCard(stats({ trend: 2 }))

    const chip = within(group).getByTestId("trend-chip")
    expect(chip).toHaveTextContent("2")
    expect(chip).toHaveAttribute("data-unit", "events")
  })

  it("titles the card from the activity namespace", () => {
    const requested: string[] = []
    const { group } = renderCard(stats(), requested)

    expect(requested).toContain("activity")
    expect(within(group).getByText("Participation")).toBeInTheDocument()
  })
})
