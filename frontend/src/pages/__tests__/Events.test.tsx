import type { ReactNode } from "react"
import { createInstance } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import enEvents from "@/i18n/locales/en/events.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import Events from "../Events"

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/components/motion/PageFadeIn", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("@/features/events", () => ({
  EventsFeature: () => <section aria-label="Events feed">Events content</section>,
}))

function createLazyEventsI18n() {
  const failedNamespaces: string[] = []
  const instance = createInstance()
  instance.on("failedLoading", (_lng, namespace) => {
    failedNamespaces.push(namespace)
  })
  void instance
    .use({
      type: "backend",
      read(
        _language: string,
        namespace: string,
        callback: (err: Error | null, data: unknown) => void
      ) {
        if (namespace === "events") {
          callback(null, enEvents)
          return
        }
        if (namespace === "navigation") {
          callback(null, enNavigation)
          return
        }
        callback(new Error(`Unknown namespace: ${namespace}`), null)
      },
    })
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: "en",
      defaultNS: "navigation",
      fallbackNS: false,
      ns: ["navigation"],
      partialBundledLanguages: true,
      initAsync: false,
      react: { useSuspense: false },
      interpolation: { escapeValue: false },
    })
  return { instance, failedNamespaces }
}

describe("Events page", () => {
  it("loads the events namespace on demand and sets localized SEO metadata", () => {
    const { instance, failedNamespaces } = createLazyEventsI18n()

    render(
      <I18nextProvider i18n={instance}>
        <Events />
      </I18nextProvider>
    )

    expect(screen.getByRole("region", { name: "Events feed" })).toBeInTheDocument()
    expect(document.title).toBe(`${enEvents.pageTitle} | University Ecosystem`)

    const descriptionMeta = document.head.querySelector('meta[name="description"]')
    expect(descriptionMeta).toHaveAttribute("content", enEvents.pageDescription)
    expect(descriptionMeta).not.toHaveAttribute("content", enNavigation.brandDescription)
    expect(failedNamespaces).toEqual([])
  })
})
