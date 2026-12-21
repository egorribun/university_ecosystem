import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/components/ui/WeatherWidget", () => ({
  default: () => <div data-testid="weather-widget" />,
}))

import { DashboardHero } from "@/components/dashboard/DashboardHero"

describe("DashboardHero loading announcements", () => {
  it("announces the loading greeting text inside the polite status region", () => {
    render(
      <DashboardHero
        user={null}
        time={new Date(2026, 7, 3, 9, 15)}
        hh="09"
        mm="15"
        dateStr="Monday, 3 August"
        isClockReady={false}
      />
    )

    const status = screen.getByRole("status", { name: "Loading greeting" })
    expect(status).toHaveTextContent("Loading greeting")
  })
})
