import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"

import TrendChip from "../TrendChip"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

function renderChip(value: number, unit: "percent" | "percentagePoints" | "points" | "events") {
  const requested: string[] = []
  const i18n = createLazyI18n(
    { activity: enActivity },
    { language: "en", requestedNamespaces: requested }
  )
  const view = render(
    <I18nextProvider i18n={i18n}>
      <TrendChip value={value} unit={unit} />
    </I18nextProvider>
  )
  return { ...view, requested }
}

describe("TrendChip direction", () => {
  it.each([
    { value: 3, text: "+3.0%" },
    { value: 0, text: "0.0%" },
    { value: -0.04, text: "0.0%" },
  ])("shows $text as a rise, in the success tone with an upward arrow", ({ value, text }) => {
    const { container } = renderChip(value, "percent")

    const chip = screen.getByText(text).parentElement!
    expect(chip).toHaveClass("text-success-text")
    expect(chip).not.toHaveClass("text-error-text")
    expect(container.querySelector("svg")).toHaveClass("lucide-trending-up")
  })

  it.each([
    { value: -3, text: "-3.0%" },
    { value: -0.05, text: "-0.1%" },
  ])("shows $text as a fall, in the danger tone with a downward arrow", ({ value, text }) => {
    const { container } = renderChip(value, "percent")

    const chip = screen.getByText(text).parentElement!
    expect(chip).toHaveClass("text-error-text")
    expect(chip).not.toHaveClass("text-success-text")
    expect(container.querySelector("svg")).toHaveClass("lucide-trending-down")
  })

  it("loads the activity namespace for the unit names", () => {
    const { requested } = renderChip(2, "points")

    expect(requested).toContain("activity")
    expect(screen.getByText("+2.0 points")).toBeVisible()
  })
})
