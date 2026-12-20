import { Suspense, type ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import enEvents from "@/i18n/locales/en/events.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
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

describe("Events page", () => {
  it("loads the events namespace on demand and sets localized SEO metadata", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        events: enEvents,
        navigation: enNavigation,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <Events />
        </Suspense>
      </I18nextProvider>
    )

    expect(await screen.findByRole("region", { name: "Events feed" })).toBeInTheDocument()
    expect(document.title).toBe(`${enEvents.pageTitle} | University Ecosystem`)

    const descriptionMeta = document.head.querySelector('meta[name="description"]')
    expect(descriptionMeta).toHaveAttribute("content", enEvents.pageDescription)
    expect(descriptionMeta).not.toHaveAttribute("content", enNavigation.brandDescription)
    expect(failedNamespaces).toEqual([])
  })
})
