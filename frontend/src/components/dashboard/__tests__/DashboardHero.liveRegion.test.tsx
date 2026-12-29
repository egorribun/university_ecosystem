import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: "en" }),
}))

vi.mock("@/hooks/useWeather", () => ({
  useWeather: () => ({
    data: {
      conditionCode: 0,
      conditionLabel: "Clear sky",
      temperatureC: 21,
      observedAt: "2026-08-03T09:00:00.000Z",
      icon: "sun",
      translationKey: "dashboard:weather.conditions.clear",
      translationKeySuffix: "clear",
      animation: "none",
    },
    isLoading: false,
  }),
}))

import { DashboardHero } from "@/components/dashboard/DashboardHero"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { createI18nInstance } from "@/i18n/config"
import type { User } from "@/types/User"

function renderHero() {
  const i18n = createI18nInstance("en")
  const view = render(
    <I18nextProvider i18n={i18n}>
      <CampusTimezoneProvider timeZone="UTC">
        <DashboardHero
          user={{ full_name: "Ada Lovelace" } as User}
          time={new Date("2026-08-03T09:15:00.000Z")}
          hh="09"
          mm="15"
          dateStr="Monday, August 3"
        />
      </CampusTimezoneProvider>
    </I18nextProvider>
  )
  return { ...view, i18n }
}

describe("DashboardHero live regions", () => {
  it("does not wrap the ticking clock in a status or live region", () => {
    const { i18n } = renderHero()
    const clock = screen.getByLabelText(i18n.t("common:ariaCurrentTime"))
    expect(clock.closest('[role="status"], [aria-live]')).toBeNull()
  })

  it("does not nest a status region inside another status region", () => {
    const { container } = renderHero()
    const statusRegions = container.querySelectorAll('[role="status"]')
    for (const region of statusRegions) {
      expect(region.querySelector('[role="status"]')).toBeNull()
    }
  })

  it("keeps the weather widget status region", () => {
    const { container } = renderHero()
    const weatherStatus = container.querySelector('.chip-weather[role="status"]')
    expect(weatherStatus).not.toBeNull()
    expect(weatherStatus).toHaveAttribute("aria-live", "polite")
  })
})
