import { render, screen } from "@testing-library/react"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { describe, expect, it } from "vitest"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import { StoryProgressSegments, type StoryRun } from "@/components/stories/StoryProgressSegments"

function createLazyI18n() {
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      if (language === "en" && namespace === "dashboard") {
        callback(null, enDashboard as Record<string, unknown>)
      } else {
        callback(new Error(`Missing namespace ${language}/${namespace}`), false)
      }
    },
  }
  const instance = i18next.createInstance()
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: false,
      ns: [],
      defaultNS: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

const stories: DashboardStory[] = ["One", "Two", "Three"].map((title) => ({
  id: title.toLowerCase(),
  title,
  short_text: title,
  created_at: "2026-09-01T00:00:00Z",
  published_at: "2026-09-01T00:00:00Z",
  expires_at: "2026-10-01T00:00:00Z",
  is_active: true,
}))

describe("StoryProgressSegments edge behaviors", () => {
  it("loads the dashboard namespace lazily for progressbar accessible names", () => {
    const i18n = createLazyI18n()
    const run: StoryRun = { key: "two#1:0", offsetMs: 0, durationMs: 6500, paused: false }

    render(
      <I18nextProvider i18n={i18n}>
        <StoryProgressSegments
          stories={stories}
          activeIndex={1}
          progress={40}
          run={run}
          reducedMotion={false}
        />
      </I18nextProvider>
    )

    const segments = screen.getAllByRole("progressbar")
    expect(segments.map((segment) => segment.getAttribute("aria-label"))).toEqual([
      "Progress for story 1 of 3: One",
      "Progress for story 2 of 3: Two",
      "Progress for story 3 of 3: Three",
    ])
  })

  it("remounts the fill when an animated run with an empty key transitions to static rendering", () => {
    const i18n = createLazyI18n()
    const emptyKeyRun: StoryRun = { key: "", offsetMs: 0, durationMs: 6500, paused: false }

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <StoryProgressSegments
          stories={stories}
          activeIndex={1}
          progress={40}
          run={emptyKeyRun}
          reducedMotion={false}
        />
      </I18nextProvider>
    )

    const fillAt = (index: number) => screen.getAllByRole("progressbar")[index]!.firstElementChild
    const animatedFill = fillAt(1)

    rerender(
      <I18nextProvider i18n={i18n}>
        <StoryProgressSegments
          stories={stories}
          activeIndex={1}
          progress={40}
          run={emptyKeyRun}
          reducedMotion
        />
      </I18nextProvider>
    )

    const staticFill = fillAt(1)
    expect(staticFill).not.toBe(animatedFill)

    // Subsequent static progress steps reuse the mounted static fill element.
    rerender(
      <I18nextProvider i18n={i18n}>
        <StoryProgressSegments
          stories={stories}
          activeIndex={1}
          progress={64}
          run={emptyKeyRun}
          reducedMotion
        />
      </I18nextProvider>
    )
    expect(fillAt(1)).toBe(staticFill)

    // Returning to animated with empty key remounts again, and advancing to the next story remounts the completed segment.
    rerender(
      <I18nextProvider i18n={i18n}>
        <StoryProgressSegments
          stories={stories}
          activeIndex={1}
          progress={64}
          run={emptyKeyRun}
          reducedMotion={false}
        />
      </I18nextProvider>
    )
    const reanimatedFill = fillAt(1)
    expect(reanimatedFill).not.toBe(staticFill)

    rerender(
      <I18nextProvider i18n={i18n}>
        <StoryProgressSegments
          stories={stories}
          activeIndex={2}
          progress={0}
          run={emptyKeyRun}
          reducedMotion={false}
        />
      </I18nextProvider>
    )
    expect(fillAt(1)).not.toBe(reanimatedFill)
  })
})
