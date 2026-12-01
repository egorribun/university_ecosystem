import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { AchievementsSection } from "@/components/profile/AchievementsSection"
import i18n from "@/i18n/config"

describe("AchievementsSection", () => {
  it.each([
    ["ru", "Учёный совет"],
    ["en", "Academic Board"],
  ])(
    "localizes a missing issuer in %s while preserving a supplied issuer",
    async (locale, fallback) => {
      await i18n.changeLanguage(locale)
      render(
        <AchievementsSection
          achievements={[
            { key: "missing", name: "Award without issuer" },
            { key: "provided", name: "Award with issuer", issuer: "Northbridge University" },
          ]}
          onAchievementClick={vi.fn()}
        />
      )

      expect(screen.getByText(fallback)).toBeInTheDocument()
      expect(screen.getByText("Northbridge University")).toBeInTheDocument()
    }
  )

  it("uses the issuer fallback and reports the clicked achievement", async () => {
    const achievement = { key: "first", name: "Dean's list" }
    const onAchievementClick = vi.fn()
    render(
      <AchievementsSection achievements={[achievement]} onAchievementClick={onAchievementClick} />
    )

    expect(screen.getByText("Academic Board")).toBeInTheDocument()
    await userEvent.click(screen.getByText("Dean's list"))
    expect(onAchievementClick).toHaveBeenCalledWith(achievement)
  })
})
