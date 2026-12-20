import { Suspense, type ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import enNavigation from "@/i18n/locales/en/navigation.json"
import enNews from "@/i18n/locales/en/news.json"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import News from "../News"

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/features/news", () => ({
  NewsFeature: () => <section aria-label="News feed">News content</section>,
}))

describe("News page", () => {
  it("loads the news namespace on demand and sets localized SEO metadata", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        news: enNews,
        navigation: enNavigation,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <News />
        </Suspense>
      </I18nextProvider>
    )

    expect(await screen.findByRole("region", { name: "News feed" })).toBeInTheDocument()
    expect(document.title).toBe(`${enNews.pageTitle} | University Ecosystem`)

    const descriptionMeta = document.head.querySelector('meta[name="description"]')
    expect(descriptionMeta).toHaveAttribute("content", enNews.pageDescription)
    expect(descriptionMeta).not.toHaveAttribute("content", enNavigation.brandDescription)
    expect(failedNamespaces).toEqual([])
  })
})
