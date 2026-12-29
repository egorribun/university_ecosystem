import { describe, expect, it } from "vitest"
import { screen } from "@testing-library/react"

import { ActivityComparativeCard } from "@/features/activity/components/ActivityComparativeCard"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

// See ActivityBarChart.test.tsx for the render-helper rationale. The comparative
// card renders formatValue(current) directly (namespace-independent) plus a
// sign-based trend branch (up / down / unchanged) and a NaN-guarded formatter.

describe("ActivityComparativeCard", () => {
  it("defaults both current and previous values to counts when format is omitted", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityComparativeCard
          label="Events"
          current={12}
          previous={9}
          delta={100 / 3}
          colorVar="var(--x)"
        />
      ),
      authProvider: false,
    })

    expect(screen.getByText("12")).toBeVisible()
    expect(screen.getByText("vs 9")).toBeVisible()
    expect(screen.getByText("+33.3%")).toBeVisible()
  })

  it("renders a positive delta as an up-trend", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityComparativeCard
          label="Attendance"
          current={85}
          previous={80}
          delta={5}
          format="percent"
          colorVar="var(--x)"
        />
      ),
      authProvider: false,
    })

    expect(screen.getByText("Attendance")).toBeInTheDocument()
    expect(screen.getByText("85%")).toBeInTheDocument() // formatValue(current, percent)
    expect(screen.getByText("+5.0%")).toBeInTheDocument() // positive delta gets a "+"
  })

  it("renders a negative delta as a down-trend", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityComparativeCard
          label="GPA"
          current={3.2}
          previous={4}
          delta={-0.8}
          format="decimal"
          colorVar="var(--x)"
        />
      ),
      authProvider: false,
    })

    expect(screen.getByText("3.2")).toBeInTheDocument() // decimal format
    expect(screen.getByText("-0.8%")).toBeInTheDocument() // negative delta (no "+")
  })

  it("uses the count format and NaN-guards the current value", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityComparativeCard
          label="Events"
          current={Number.NaN}
          previous={2}
          delta={0}
          format="count"
          colorVar="var(--x)"
        />
      ),
      authProvider: false,
    })

    // Number.isFinite(NaN) is false → guarded to 0 → count → "0".
    expect(screen.getByText("0")).toBeInTheDocument()
  })

  it.each([-0.04, 0.04, Number.NaN])(
    "renders delta %s as neutral unchanged without signed zero styling",
    async (delta) => {
      const { container } = await renderWithRouter({
        ui: () => (
          <ActivityComparativeCard
            label="Attendance"
            current={80}
            previous={80}
            delta={delta}
            format="percent"
            colorVar="var(--x)"
          />
        ),
        authProvider: false,
      })

      const unchanged = screen.getByText("Unchanged")
      expect(unchanged).toBeVisible()
      expect(unchanged).toHaveClass("text-text-tertiary")
      expect(unchanged).not.toHaveClass("text-success-text")
      expect(unchanged).not.toHaveClass("text-error-text")
      expect(screen.queryByText(/^[+-]?0\.0%$/u)).not.toBeInTheDocument()
      expect(container.querySelector(".text-success-text")).not.toBeInTheDocument()
      expect(container.querySelector(".text-error-text")).not.toBeInTheDocument()
    }
  )
})
