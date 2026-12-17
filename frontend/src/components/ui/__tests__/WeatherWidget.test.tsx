import { render, screen } from "@testing-library/react"
import { createInstance, type BackendModule } from "i18next"
import { CloudLightning, CloudRain, Snowflake, Thermometer, type LucideIcon } from "lucide-react"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { UseWeatherResult } from "@/hooks/useWeather"
import enCommon from "@/i18n/locales/en/common.json"
import enDashboard from "@/i18n/locales/en/dashboard.json"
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

const createLazyI18n = (bundles: Record<string, Record<string, unknown>>) => {
  const instance = createInstance()
  const backend: BackendModule = {
    type: "backend",
    init: () => undefined,
    read: (_language, namespace, callback) => {
      const resource = bundles[namespace]
      if (resource) {
        callback(null, resource)
        return
      }
      callback(new Error(`Missing namespace: ${namespace}`), null)
    },
  }
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      initAsync: false,
      ns: [],
      defaultNS: false,
      fallbackLng: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    })
  return instance
}

const renderIconMarkup = (Icon: LucideIcon): string => {
  const { container, unmount } = render(<Icon size={16} aria-hidden="true" />)
  const markup = container.querySelector("svg")?.innerHTML ?? ""
  unmount()
  return markup
}

describe("WeatherWidget", () => {
  beforeEach(() => {
    weatherHookState.set({
      data: createWeatherData(),
      isLoading: false,
      error: null,
      refresh: async () => undefined,
    })
  })

  it.each<[string, LucideIcon]>([
    ["drizzle", CloudRain],
    ["freezingDrizzle", CloudRain],
    ["rain", CloudRain],
    ["freezingRain", CloudRain],
    ["snow", Snowflake],
    ["snowShowers", Snowflake],
    ["thunderstorm", CloudLightning],
  ])("maps the %s weather condition to its dedicated line icon", (suffix, ExpectedIcon) => {
    const expectedMarkup = renderIconMarkup(ExpectedIcon)
    const fallbackMarkup = renderIconMarkup(Thermometer)
    expect(expectedMarkup).not.toBe(fallbackMarkup)

    weatherHookState.set({
      data: createWeatherData({
        translationKeySuffix: suffix,
        translationKey: `dashboard:weather.conditions.${suffix}`,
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

    const status = screen.getByRole("status")
    const svg = status.querySelector("svg")
    expect(svg).not.toBeNull()
    expect(svg?.innerHTML).toBe(expectedMarkup)
    expect(svg?.innerHTML).not.toBe(fallbackMarkup)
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
})
