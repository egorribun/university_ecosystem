import type { ReactNode } from "react"
import { createInstance } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import enNavigation from "@/i18n/locales/en/navigation.json"
import enNews from "@/i18n/locales/en/news.json"
import News from "../News"

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/features/news", () => ({
  NewsFeature: () => <section aria-label="News feed">News content</section>,
}))

function createLazyNewsI18n() {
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
        if (namespace === "news") {
          callback(null, enNews)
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

describe("News page", () => {
  it("loads the news namespace on demand and sets localized SEO metadata", () => {
    const { instance, failedNamespaces } = createLazyNewsI18n()

    render(
      <I18nextProvider i18n={instance}>
        <News />
      </I18nextProvider>
    )

    expect(screen.getByRole("region", { name: "News feed" })).toBeInTheDocument()
    expect(document.title).toBe(`${enNews.pageTitle} | University Ecosystem`)

    const descriptionMeta = document.head.querySelector('meta[name="description"]')
    expect(descriptionMeta).toHaveAttribute("content", enNews.pageDescription)
    expect(descriptionMeta).not.toHaveAttribute("content", enNavigation.brandDescription)
    expect(failedNamespaces).toEqual([])
  })
})
