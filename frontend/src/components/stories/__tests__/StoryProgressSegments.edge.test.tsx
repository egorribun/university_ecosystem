import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { StoryProgressSegments, type StoryRun } from "@/components/stories/StoryProgressSegments"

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
    const i18n = createLazyI18n({ dashboard: enDashboard })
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
})
