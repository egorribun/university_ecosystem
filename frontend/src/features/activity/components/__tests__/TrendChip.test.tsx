import { act, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"

import TrendChip from "../TrendChip"
import enActivity from "@/i18n/locales/en/activity.json"
import ruActivity from "@/i18n/locales/ru/activity.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"

const LOCALE_BUNDLES: Record<string, Record<string, Record<string, unknown>>> = {
  en: { activity: enActivity },
  ru: { activity: ruActivity },
}

describe("TrendChip", () => {
  it("loads the activity namespace lazily and pluralizes both positive and negative singular counts", () => {
    const instance = createLazyI18n(LOCALE_BUNDLES, { language: "en" })

    render(
      <I18nextProvider i18n={instance}>
        <div>
          <TrendChip value={2.5} unit="percentagePoints" />
          <TrendChip value={1} unit="points" />
          <TrendChip value={-1} unit="points" />
          <TrendChip value={-3} unit="events" />
        </div>
      </I18nextProvider>
    )

    expect(screen.getByText("+2.5 pp")).toBeVisible()
    expect(screen.getByText("+1.0 point")).toBeVisible()
    expect(screen.getByText("-1.0 point")).toBeVisible()
    expect(screen.getByText("-3 events")).toBeVisible()
  })

  it("formats percent unit with fixed decimal notation without locale grouping in English", () => {
    const instance = createLazyI18n(LOCALE_BUNDLES, { language: "en" })

    render(
      <I18nextProvider i18n={instance}>
        <TrendChip value={1234.5} unit="percent" />
      </I18nextProvider>
    )

    expect(screen.getByText("+1234.5%")).toBeVisible()
  })

  it("formats percent unit with a dot decimal while localizing non-percent units in Russian", () => {
    const instance = createLazyI18n(LOCALE_BUNDLES, { language: "ru" })

    render(
      <I18nextProvider i18n={instance}>
        <div>
          <TrendChip value={2.5} unit="percent" />
          <TrendChip value={2.5} unit="percentagePoints" />
        </div>
      </I18nextProvider>
    )

    expect(screen.getByText("+2.5%")).toBeVisible()
    expect(screen.getByText("+2,5 п.п.")).toBeVisible()
  })

  it.each([
    { label: "positive trend", value: 2.5, expectedText: "+2.5 pp" },
    { label: "exact zero trend", value: 0, expectedText: "0.0 pp" },
    { label: "negative value that rounds to zero", value: -0.04, expectedText: "0.0 pp" },
    { label: "negative trend", value: -2.5, expectedText: "-2.5 pp" },
    {
      label: "small negative trend below rounding threshold",
      value: -0.1,
      expectedText: "-0.1 pp",
    },
  ])("formats signed trend text for $label", ({ value, expectedText }) => {
    const instance = createLazyI18n(LOCALE_BUNDLES, { language: "en" })
    render(
      <I18nextProvider i18n={instance}>
        <TrendChip value={value} unit="percentagePoints" />
      </I18nextProvider>
    )

    expect(screen.getByText(expectedText)).toBeVisible()
  })

  it("updates localized unit formatting when the active language changes", () => {
    const instance = createLazyI18n(LOCALE_BUNDLES, { language: "en" })

    render(
      <I18nextProvider i18n={instance}>
        <TrendChip value={2.5} unit="percentagePoints" />
      </I18nextProvider>
    )

    expect(screen.getByText("+2.5 pp")).toBeVisible()

    act(() => {
      void instance.changeLanguage("ru")
    })

    expect(screen.getByText("+2,5 п.п.")).toBeVisible()
  })
})
