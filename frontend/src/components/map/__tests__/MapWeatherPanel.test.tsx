import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
const hoisted = vi.hoisted(() => ({ reducedMotion: true }))

vi.mock("@/hooks/useMediaQuery", () => ({ default: () => hoisted.reducedMotion }))

import { MapWeatherBadge } from "@/components/map/MapWeatherBadge"
import { MapWeatherPanel } from "@/components/map/MapWeatherPanel"
import type { MapWeatherData } from "@/hooks/useMapWeather"

const WEATHER: MapWeatherData = {
  temperature: 5,
  weatherCode: 1,
  isDay: true,
  condition: "clear",
  feelsLike: 3,
  windSpeed: 4,
  humidity: 60,
  uvIndex: 2,
  hourlyForecast: [
    { hour: 9, temperature: 4, condition: "clear" },
    { hour: 10, temperature: 6, condition: "cloudy" },
  ],
}

vi.mock("@/hooks/useMapWeather", () => ({
  useMapWeather: () => ({ data: WEATHER, isLoading: false }),
}))

const baseProps = { data: WEATHER, open: true, onClose: vi.fn() }

describe("MapWeatherPanel", () => {
  it("renders nothing when closed", () => {
    render(<MapWeatherPanel {...baseProps} open={false} />)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("renders the weather dialog with stat cards when open", () => {
    render(<MapWeatherPanel {...baseProps} />)
    const dialog = screen.getByRole("dialog", { name: "weather.detailsTitle" })
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveAttribute("aria-labelledby")
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)).toBe(
      screen.getByRole("heading", { level: 2, name: "weather.detailsTitle" })
    )
    expect(screen.getByRole("dialog")).not.toHaveAttribute("aria-modal")
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-describedby")
    expect(screen.getByText("weather.detailsTitle")).toBeInTheDocument()
    expect(screen.getByText("weather.feelsLike")).toBeInTheDocument()
    expect(screen.getByText("weather.humidity")).toBeInTheDocument()
    expect(screen.getByText("+3°")).toBeInTheDocument()
    expect(screen.getByText("60%")).toBeInTheDocument()
  })

  it("renders the hourly forecast columns", () => {
    render(<MapWeatherPanel {...baseProps} />)
    expect(screen.getByText("weather.hourlyForecast")).toBeInTheDocument()
    expect(screen.getByText("09")).toBeInTheDocument()
    expect(screen.getByText("10")).toBeInTheDocument()
  })

  it("lets the weather badge toggle the panel closed without an early outside dismissal", () => {
    vi.useFakeTimers()
    try {
      render(<MapWeatherBadge />)
      const badge = screen.getByRole("button", { name: "weather.ariaLabel" })
      fireEvent.click(badge)
      expect(badge).toHaveAttribute("aria-expanded", "true")
      act(() => vi.runOnlyPendingTimers())

      fireEvent.pointerDown(screen.getByRole("dialog"))
      expect(badge).toHaveAttribute("aria-expanded", "true")
      fireEvent.pointerDown(badge)
      expect(badge).toHaveAttribute("aria-expanded", "true")
      fireEvent.click(badge)
      expect(badge).toHaveAttribute("aria-expanded", "false")
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

      fireEvent.click(badge)
      act(() => vi.runOnlyPendingTimers())
      fireEvent.pointerDown(document.body)
      expect(badge).toHaveAttribute("aria-expanded", "false")
    } finally {
      vi.useRealTimers()
    }
  })

  it("dismisses when the empty weather row outside the badge is pressed", () => {
    vi.useFakeTimers()
    try {
      render(<MapWeatherBadge />)
      const badge = screen.getByRole("button", { name: "weather.ariaLabel" })
      fireEvent.click(badge)
      act(() => vi.runOnlyPendingTimers())
      expect(screen.getByRole("dialog")).toBeInTheDocument()
      const row = badge.parentElement
      expect(row).not.toBeNull()

      fireEvent.pointerDown(row!)

      expect(badge).toHaveAttribute("aria-expanded", "false")
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it("fires onClose from the close button", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<MapWeatherPanel {...baseProps} onClose={onClose} />)
    await user.click(screen.getByRole("button", { name: "common:buttons.close" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("closes on outside pointer and Escape, while ignoring inside and unrelated keys", () => {
    vi.useFakeTimers()
    try {
      const onClose = vi.fn()
      render(<MapWeatherPanel {...baseProps} onClose={onClose} />)
      const dialog = screen.getByRole("dialog")

      act(() => {
        vi.runOnlyPendingTimers()
      })

      fireEvent.pointerDown(dialog)
      fireEvent.keyDown(window, { key: "Enter" })
      expect(onClose).not.toHaveBeenCalled()

      fireEvent.pointerDown(document.body)
      fireEvent.keyDown(window, { key: "Escape" })
      expect(onClose).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores an already-handled Escape and consumes an unhandled one only once", () => {
    const onClose = vi.fn()
    const { unmount } = render(<MapWeatherPanel {...baseProps} onClose={onClose} />)
    const close = screen.getByRole("button", { name: "common:buttons.close" })
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    handled.preventDefault()
    fireEvent(close, handled)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.keyDown(close, { key: "Escape" })
    expect(onClose).toHaveBeenCalledOnce()

    const otherDialog = document.createElement("div")
    otherDialog.setAttribute("role", "dialog")
    const otherButton = document.createElement("button")
    otherDialog.appendChild(otherButton)
    document.body.appendChild(otherDialog)
    fireEvent.keyDown(otherButton, { key: "Escape" })
    expect(onClose).toHaveBeenCalledOnce()
    otherDialog.remove()

    unmount()
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.keyDown(window, { key: "Escape" })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("renders motion, negative values, night clear, unknown conditions, and an empty forecast", () => {
    hoisted.reducedMotion = false
    const data: MapWeatherData = {
      ...WEATHER,
      feelsLike: -3,
      isDay: false,
      hourlyForecast: [
        { hour: 0, temperature: -2, condition: "clear" },
        { hour: 1, temperature: -1, condition: "unknown" as never },
      ],
    }

    const { rerender } = render(<MapWeatherPanel {...baseProps} data={data} />)
    expect(screen.getByText("-3°")).toBeInTheDocument()
    expect(screen.getByText("-2°")).toBeInTheDocument()
    expect(screen.getByText("00")).toBeInTheDocument()

    rerender(<MapWeatherPanel {...baseProps} data={{ ...data, hourlyForecast: [] }} />)
    expect(screen.queryByText("weather.hourlyForecast")).not.toBeInTheDocument()
  })

  it("restores focus to the weather badge on Close button and Escape, but not on outside click", () => {
    render(
      <>
        <MapWeatherBadge />
        <button type="button">Outside</button>
      </>
    )
    const badge = screen.getByRole("button", { name: "weather.ariaLabel" })
    const outsideButton = screen.getByRole("button", { name: "Outside" })

    fireEvent.click(badge)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    const closeButtonAfterClick = screen.getByRole("button", { name: "common:buttons.close" })
    closeButtonAfterClick.focus()
    fireEvent.click(closeButtonAfterClick)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(document.activeElement).toBe(badge)

    fireEvent.click(badge)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    const closeButtonAfterEscape = screen.getByRole("button", { name: "common:buttons.close" })
    closeButtonAfterEscape.focus()
    fireEvent.keyDown(closeButtonAfterEscape, { key: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(document.activeElement).toBe(badge)

    vi.useFakeTimers()
    try {
      fireEvent.click(badge)
      expect(screen.getByRole("dialog")).toBeInTheDocument()
      act(() => vi.runOnlyPendingTimers())
      outsideButton.focus()
      fireEvent.pointerDown(outsideButton)
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(document.activeElement).toBe(outsideButton)
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves the focus in another field when Escape closes the panel from there", () => {
    render(
      <>
        <MapWeatherBadge />
        <input aria-label="Map search" />
      </>
    )
    fireEvent.click(screen.getByRole("button", { name: "weather.ariaLabel" }))
    const search = screen.getByRole("textbox", { name: "Map search" })
    search.focus()

    fireEvent.keyDown(search, { key: "Escape" })

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(document.activeElement).toBe(search)
  })

  it("closes cleanly on Close button and Escape when dismissBoundaryRef has a null current target", () => {
    const onClose = vi.fn()
    render(
      <MapWeatherPanel {...baseProps} onClose={onClose} dismissBoundaryRef={{ current: null }} />
    )
    const closeButton = screen.getByRole("button", { name: "common:buttons.close" })
    fireEvent.click(closeButton)
    fireEvent.keyDown(closeButton, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
