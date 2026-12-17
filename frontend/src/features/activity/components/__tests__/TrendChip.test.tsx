import { act, render, screen } from "@testing-library/react"
import { createInstance, type BackendModule } from "i18next"
import { TrendingDown as TrendingDownIcon, TrendingUp as TrendingUpIcon } from "lucide-react"
import type { ReactElement } from "react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"

import TrendChip from "../TrendChip"
import enActivity from "@/i18n/locales/en/activity.json"
import ruActivity from "@/i18n/locales/ru/activity.json"

const LOCALE_BUNDLES: Record<string, Record<string, Record<string, unknown>>> = {
  en: { activity: enActivity },
  ru: { activity: ruActivity },
}

function createLazyI18n(language: "en" | "ru") {
  const requestedNamespaces: string[] = []
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(lng, ns, callback) {
      requestedNamespaces.push(ns)
      const bundle = LOCALE_BUNDLES[lng]?.[ns]
      if (bundle) {
        callback(null, bundle)
      } else {
        callback(new Error(`Missing namespace ${lng}/${ns}`), false)
      }
    },
  }

  const instance = createInstance()
  instance.use(backend)
  instance.init({
    lng: language,
    initAsync: false,
    ns: [],
    defaultNS: false,
    fallbackLng: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  })
  return { instance, requestedNamespaces }
}

function readSvgGeometry(container: HTMLElement): string[] {
  const svg = container.querySelector("svg")
  expect(svg).not.toBeNull()
  return Array.from(svg!.children, (child) => {
    const path = child.getAttribute("d") ?? child.getAttribute("points") ?? ""
    return `${child.tagName.toLowerCase()}:${path}`
  })
}

function measureReferenceIcon(icon: ReactElement): string[] {
  const { container, unmount } = render(icon)
  const geometry = readSvgGeometry(container)
  unmount()
  return geometry
}

describe("TrendChip", () => {
  it("loads the activity namespace lazily to render localized units in English", () => {
    const { instance, requestedNamespaces } = createLazyI18n("en")

    expect(instance.hasLoadedNamespace("activity")).toBe(false)

    render(
      <I18nextProvider i18n={instance}>
        <div>
          <TrendChip value={2.5} unit="percentagePoints" />
          <TrendChip value={1} unit="points" />
          <TrendChip value={-3} unit="events" />
        </div>
      </I18nextProvider>
    )

    expect(requestedNamespaces).toContain("activity")
    expect(screen.getByText("+2.5 pp")).toBeVisible()
    expect(screen.getByText("+1.0 point")).toBeVisible()
    expect(screen.getByText("-3 events")).toBeVisible()
  })

  it("formats percent unit with fixed decimal notation without locale grouping in English", () => {
    const { instance } = createLazyI18n("en")

    render(
      <I18nextProvider i18n={instance}>
        <TrendChip value={1234.5} unit="percent" />
      </I18nextProvider>
    )

    expect(screen.getByText("+1234.5%")).toBeVisible()
  })

  it("formats percent unit with a dot decimal while localizing non-percent units in Russian", () => {
    const { instance } = createLazyI18n("ru")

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
  ])("uses the upward icon for $label", ({ value, expectedText }) => {
    const upwardGeometry = measureReferenceIcon(<TrendingUpIcon />)
    const downwardGeometry = measureReferenceIcon(<TrendingDownIcon />)
    const { instance } = createLazyI18n("en")
    const { container } = render(
      <I18nextProvider i18n={instance}>
        <TrendChip value={value} unit="percentagePoints" />
      </I18nextProvider>
    )

    expect(screen.getByText(expectedText)).toBeVisible()
    expect(readSvgGeometry(container)).toEqual(upwardGeometry)
    expect(readSvgGeometry(container)).not.toEqual(downwardGeometry)
  })

  it.each([
    { label: "negative trend", value: -2.5, expectedText: "-2.5 pp" },
    {
      label: "small negative trend below rounding threshold",
      value: -0.1,
      expectedText: "-0.1 pp",
    },
  ])("uses the downward icon for $label", ({ value, expectedText }) => {
    const upwardGeometry = measureReferenceIcon(<TrendingUpIcon />)
    const downwardGeometry = measureReferenceIcon(<TrendingDownIcon />)
    const { instance } = createLazyI18n("en")
    const { container } = render(
      <I18nextProvider i18n={instance}>
        <TrendChip value={value} unit="percentagePoints" />
      </I18nextProvider>
    )

    expect(screen.getByText(expectedText)).toBeVisible()
    expect(readSvgGeometry(container)).toEqual(downwardGeometry)
    expect(readSvgGeometry(container)).not.toEqual(upwardGeometry)
  })

  it("updates localized unit formatting when the active language changes", () => {
    const { instance } = createLazyI18n("en")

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
