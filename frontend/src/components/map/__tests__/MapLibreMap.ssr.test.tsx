/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { createElement, type ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"

vi.mock("react-map-gl/maplibre", () => ({
  Map: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  Layer: () => null,
  useMap: () => ({ current: null }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", resolvedLanguage: "en" },
  }),
}))
vi.mock("@/utils/deviceCapabilities", () => ({
  isLowPowerDevice: () => false,
}))
vi.mock("@/components/map/BuildingMarker", () => ({ BuildingMarker: () => null }))
vi.mock("@/components/map/POIMarker", () => ({ POIMarker: () => null }))
vi.mock("@/components/map/EventMarker", () => ({ EventMarker: () => null }))
vi.mock("@/components/map/MapControls", () => ({ MapControls: () => null }))
vi.mock("@/components/map/WeatherParticles", () => ({ WeatherParticles: () => null }))

import { MapLibreMapComponent } from "@/components/map/MapLibreMap"

describe("MapLibreMap SSR", () => {
  it("renders cleanly on the server without window", () => {
    const html = renderToString(
      <MapLibreMapComponent
        selectedBuilding={null}
        activeCategory="all"
        highlightedBuilding={null}
        onSelectBuilding={vi.fn()}
        onDeselectBuilding={vi.fn()}
      />
    )
    expect(html).toContain('role="application"')
    expect(html).toContain("a11y.mapKeyboardHint")
  })
})
