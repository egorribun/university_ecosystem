import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { UseWeatherResult } from "@/hooks/useWeather"
import enCommon from "@/i18n/locales/en/common.json"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import WeatherWidget from "../WeatherWidget"

type WeatherData = NonNullable<UseWeatherResult["data"]>

const createWeatherData = (overrides: Partial<WeatherData> = {}): WeatherData => ({
  conditionCode: 0,
  conditionLabel: "Clear sky",
  temperatureC: 21,
  observedAt: "2026-09-15T08:45:00.000Z",
  icon: "sun",
  translationKeySuffix: "clear",
  translationKey: "dashboard:weather.conditions.clear",
  animation: "glow",
  ...overrides,
})

const weatherHookState = vi.hoisted(() => {
  let current: UseWeatherResult = {
    data: null,
    isLoading: false,
    error: null,
    refresh: async () => undefined,
  }
  return {
    get: () => current,
    set: (next: UseWeatherResult) => {
      current = next
    },
  }
})

vi.mock("@/hooks/useWeather", () => ({
  useWeather: () => weatherHookState.get(),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: "en" as const }),
}))

describe("WeatherWidget", () => {
  beforeEach(() => {
    weatherHookState.set({
      data: createWeatherData(),
      isLoading: false,
      error: null,
      refresh: async () => undefined,
    })
  })

  it("rounds fractional temperatures below .5 down to the nearest integer", () => {
    weatherHookState.set({
      data: createWeatherData({ temperatureC: 20.4 }),
      isLoading: false,
      error: null,
      refresh: async () => undefined,
    })
    const i18n = createLazyI18n({ dashboard: enDashboard, common: enCommon })

    render(
      <I18nextProvider i18n={i18n}>
        <WeatherWidget />
      </I18nextProvider>
    )

    const status = screen.getByRole("status", {
      name: "Weather. Clear sky. Temperature +20°C.",
    })
    expect(status).toHaveAttribute("title", "Weather · Clear sky · +20°")
    expect(screen.getByRole("tooltip")).toHaveTextContent("Weather · Clear sky · +20°")
  })

  it("loads the common namespace lazily for the loading skeleton label", () => {
    weatherHookState.set({
      data: null,
      isLoading: true,
      error: null,
      refresh: async () => undefined,
    })
    const i18n = createLazyI18n({ dashboard: enDashboard, common: enCommon })

    render(
      <I18nextProvider i18n={i18n}>
        <WeatherWidget />
      </I18nextProvider>
    )

    expect(screen.getByLabelText("Loading…")).toBeInTheDocument()
  })

  it("loads the dashboard namespace lazily for condition, tooltip, and status announcement", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard, common: enCommon })

    render(
      <I18nextProvider i18n={i18n}>
        <WeatherWidget />
      </I18nextProvider>
    )

    const status = screen.getByRole("status", {
      name: "Weather. Clear sky. Temperature +21°C.",
    })
    expect(status).toHaveAttribute("title", "Weather · Clear sky · +21°")
    expect(screen.getByRole("tooltip")).toHaveTextContent("Weather · Clear sky · +21°")
  })

  it("falls back to data.conditionLabel when the condition key is missing from translations", () => {
    weatherHookState.set({
      data: createWeatherData({
        conditionLabel: "Coastal squall",
        temperatureC: 18,
        translationKeySuffix: "unknown",
        translationKey: "dashboard:weather.conditions.coastalSquall",
      }),
      isLoading: false,
      error: null,
      refresh: async () => undefined,
    })
    const i18n = createLazyI18n({ dashboard: enDashboard, common: enCommon })

    render(
      <I18nextProvider i18n={i18n}>
        <WeatherWidget />
      </I18nextProvider>
    )

    const status = screen.getByRole("status", {
      name: "Weather. Coastal squall. Temperature +18°C.",
    })
    expect(status).toHaveAttribute("title", "Weather · Coastal squall · +18°")
    expect(screen.getByRole("tooltip")).toHaveTextContent("Weather · Coastal squall · +18°")
  })

  it("uses defaultValue fallbacks for tooltip and status aria-label when templates are absent", () => {
    const minimalDashboard = {
      weather: {
        conditions: {
          clear: "Clear sky",
        },
      },
    }
    const i18n = createLazyI18n({ dashboard: minimalDashboard, common: enCommon })

    render(
      <I18nextProvider i18n={i18n}>
        <WeatherWidget />
      </I18nextProvider>
    )

    const status = screen.getByRole("status", {
      name: "Clear sky. Temperature +21°C.",
    })
    expect(status).toHaveAttribute("title", "Clear sky · +21°")
    expect(screen.getByRole("tooltip")).toHaveTextContent("Clear sky · +21°")
  })

  it.each([
    ["clear", "sun"],
    ["mostlyClear", "sun"],
    ["cloudy", "cloud"],
    ["fog", "cloud-fog"],
    ["drizzle", "cloud-rain"],
    ["freezingDrizzle", "cloud-rain"],
    ["rain", "cloud-rain"],
    ["freezingRain", "cloud-rain"],
    ["rainShowers", "cloud-rain"],
    ["snow", "snowflake"],
    ["snowGrains", "snowflake"],
    ["snowShowers", "snowflake"],
    ["thunderstorm", "cloud-lightning"],
    ["thunderstormHail", "cloud-lightning"],
    ["unlistedCondition", "thermometer"],
  ])("draws the %s condition with the %s icon", (suffix, iconName) => {
    weatherHookState.set({
      data: createWeatherData({ translationKeySuffix: suffix }),
      isLoading: false,
      error: null,
      refresh: async () => undefined,
    })
    const i18n = createLazyI18n({ dashboard: enDashboard, common: enCommon })

    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <WeatherWidget />
      </I18nextProvider>
    )

    const icons = container.querySelectorAll("svg.chip-weather__icon")
    expect(icons).toHaveLength(1)
    expect(icons[0]).toHaveClass(`lucide-${iconName}`)
  })

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["a missing reading", null],
  ])("renders nothing when the temperature is %s", (_label, temperatureC) => {
    weatherHookState.set({
      data: createWeatherData({ temperatureC: temperatureC as number }),
      isLoading: false,
      error: null,
      refresh: async () => undefined,
    })
    const i18n = createLazyI18n({ dashboard: enDashboard, common: enCommon })

    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <WeatherWidget />
      </I18nextProvider>
    )

    expect(container).toBeEmptyDOMElement()
  })
})
