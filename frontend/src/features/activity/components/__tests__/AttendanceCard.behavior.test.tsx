import { render, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { AttendanceStats } from "../../types"
import { AttendanceCard } from "../AttendanceCard"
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

function renderCard(attendance?: AttendanceStats | null, requestedNamespaces?: string[]) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <AttendanceCard attendance={attendance} hasInitiallyLoaded ringSize={80} />
    </I18nextProvider>
  )
  const group = view.getByRole("group", { name: "Event registration statistics" })
  return { ...view, group, bar: within(group).getByRole("progressbar") }
}

const stats = (overrides: Partial<AttendanceStats> = {}): AttendanceStats => ({
  percent: 75,
  present: 3,
  total: 4,
  trend: 0,
  periodLabel: "30 days",
  periodKey: "30d",
  recent: [],
  ...overrides,
})

describe("AttendanceCard", () => {
  it("shows the registration rate, the progress bar and the counts", () => {
    const { group, bar } = renderCard(stats())

    // once in the centre of the ring and once beside it
    expect(within(group).getAllByText("75%")).toHaveLength(2)
    expect(within(group).getByText("3/4 30 days")).toBeInTheDocument()
    expect(within(group).getByRole("img")).toHaveAccessibleName("Registration ring showing 75%")
    expect(bar).toHaveAccessibleName("Event registrations: 75%")
    expect(bar).toHaveAttribute("aria-valuenow", "75")
  })

  it("rounds the percentage in the ring label", () => {
    const { group } = renderCard(stats({ percent: 66.6 }))
    expect(within(group).getByRole("img")).toHaveAccessibleName("Registration ring showing 67%")
  })

  it("keeps the displayed percentage and the bar within 0 to 100", () => {
    const over = renderCard(stats({ percent: 140 }))
    expect(within(over.group).getByText("100%")).toBeInTheDocument()
    expect(over.bar).toHaveAttribute("aria-valuenow", "100")
    over.unmount()

    const under = renderCard(stats({ percent: -20 }))
    expect(within(under.group).getByText("0%")).toBeInTheDocument()
    expect(under.bar).toHaveAttribute("aria-valuenow", "0")
  })

  it("shows zero registrations before any attendance is known", () => {
    const { group, bar } = renderCard(null)

    expect(within(group).getAllByText("0%")).toHaveLength(2)
    expect(within(group).getByRole("img")).toHaveAccessibleName("Registration ring showing 0%")
    expect(bar).toHaveAttribute("aria-valuenow", "0")
    expect(group.querySelector("p.truncate")!.textContent).toBe("0/0 ")
  })

  it("counts a missing present or total figure as zero", () => {
    const { group } = renderCard(
      stats({ present: undefined, total: undefined } as unknown as Partial<AttendanceStats>)
    )
    expect(group.querySelector("p.truncate")!.textContent).toBe("0/0 30 days")
  })

  it("passes the change in percentage points to the trend chip", () => {
    const { group } = renderCard(stats({ trend: 4.5 }))

    const chip = within(group).getByTestId("trend-chip")
    expect(chip).toHaveTextContent("4.5")
    expect(chip).toHaveAttribute("data-unit", "percentagePoints")
  })

  it("titles the card from the activity namespace", () => {
    const requested: string[] = []
    const { group } = renderCard(stats(), requested)

    expect(requested).toContain("activity")
    expect(within(group).getByText("Event registrations")).toBeInTheDocument()
  })
})
