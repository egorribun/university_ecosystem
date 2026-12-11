/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/utils/deviceCapabilities", () => ({
  isLowPowerDevice: () => false,
}))

import { WeatherParticles } from "@/components/map/WeatherParticles"

describe("WeatherParticles SSR", () => {
  it("renders the canvas container on the server when document is undefined", () => {
    const html = renderToString(<WeatherParticles condition="rain" isDark={false} />)
    expect(html).toContain("<canvas")
    expect(html).toContain('aria-hidden="true"')
  })
})
