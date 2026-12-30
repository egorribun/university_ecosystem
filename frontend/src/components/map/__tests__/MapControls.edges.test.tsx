import type { MutableRefObject } from "react"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { MapRef } from "react-map-gl/maplibre"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))

import { MapControls } from "@/components/map/MapControls"

describe("MapControls edges", () => {
  it("syncs the 3D toggle immediately when the map becomes ready with a different pitch", () => {
    const map = {
      getPitch: vi.fn(() => 0),
      on: vi.fn(),
      off: vi.fn(),
    }
    const ref: MutableRefObject<MapRef | null> = { current: null }

    const { rerender } = render(<MapControls mapRef={ref} initialPitch={45} mapReady={false} />)
    const pitchButton = screen.getByRole("button", { name: "controls.pitchToggle" })
    expect(pitchButton).toHaveAttribute("aria-pressed", "true")

    ref.current = { getMap: vi.fn(() => map) } as unknown as MapRef
    rerender(<MapControls mapRef={ref} initialPitch={45} mapReady />)

    expect(pitchButton).toHaveAttribute("aria-pressed", "false")
  })
})
