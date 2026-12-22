import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { MapWeatherData } from "@/hooks/useMapWeather"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("lucide-react", () => {
  const icon = (name: string) => {
    const IconStub = () => <svg data-testid={`weather-icon-${name}`} aria-hidden="true" />
    IconStub.displayName = name
    return IconStub
  }

  return {
    Thermometer: icon("thermometer"),
    Wind: icon("wind"),
    Droplets: icon("droplets"),
    Sun: icon("sun"),
    X: icon("close"),
    Cloud: icon("cloud"),
    CloudRain: icon("cloud-rain"),
    Snowflake: icon("snowflake"),
    CloudFog: icon("cloud-fog"),
    CloudLightning: icon("cloud-lightning"),
    Moon: icon("moon"),
  }
})

import { MapWeatherPanel } from "@/components/map/MapWeatherPanel"

const BOUNDARY_WEATHER: MapWeatherData = {
  temperature: 10,
  weatherCode: 0,
  isDay: true,
  condition: "clear",
  feelsLike: 9,
  windSpeed: 3,
  humidity: 55,
  uvIndex: 4,
  hourlyForecast: [
    { hour: 5, temperature: 4, condition: "clear" },
    { hour: 6, temperature: 6, condition: "clear" },
    { hour: 20, temperature: 15, condition: "clear" },
    { hour: 21, temperature: 11, condition: "clear" },
  ],
}

describe("MapWeatherPanel hour and Escape boundaries", () => {
  it("switches clear-sky hourly icons at exact 05/06 dawn and 20/21 dusk boundaries", () => {
    render(<MapWeatherPanel data={BOUNDARY_WEATHER} open onClose={vi.fn()} />)

    const expectHourIcon = (hourText: string, expectedIcon: "sun" | "moon") => {
      const hourColumn = screen.getByText(hourText).parentElement
      expect(hourColumn).not.toBeNull()
      expect(within(hourColumn!).getByTestId(`weather-icon-${expectedIcon}`)).toBeInTheDocument()
    }

    expectHourIcon("05", "moon")
    expectHourIcon("06", "sun")
    expectHourIcon("20", "sun")
    expectHourIcon("21", "moon")
  })

  it("invokes onClose only once when a non-cancelable Escape bubbles from document.body to window", () => {
    const onClose = vi.fn()
    render(<MapWeatherPanel data={BOUNDARY_WEATHER} open onClose={onClose} />)

    const bubblingNonCancelableEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: false,
    })
    fireEvent(document.body, bubblingNonCancelableEscape)

    expect(onClose).toHaveBeenCalledOnce()

    const directWindowEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: false,
      cancelable: false,
    })
    window.dispatchEvent(directWindowEscape)

    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
