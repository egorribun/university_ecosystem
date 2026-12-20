import { Suspense, type ReactNode } from "react"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import { I18nextProvider } from "react-i18next"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import enActivity from "@/i18n/locales/en/activity.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import Activity from "../Activity"

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/components/motion/PageFadeIn", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("@/features/activity", () => ({
  ActivityFeature: () => <section aria-label="Activity content">Activity content</section>,
}))

describe("Activity page", () => {
  it("loads the activity namespace without unknown requests before rendering SEO metadata and page content", async () => {
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        activity: enActivity,
        navigation: enNavigation,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <Activity />
        </Suspense>
      </I18nextProvider>
    )

    expect(await screen.findByRole("region", { name: "Activity content" })).toBeInTheDocument()
    expect(document.title).toBe(`${enActivity.title} | University Ecosystem`)
    expect(document.head.querySelector<HTMLMetaElement>('meta[name="description"]')?.content).toBe(
      enActivity.pageDescription
    )
    expect(failedNamespaces).toEqual([])
  })
})
