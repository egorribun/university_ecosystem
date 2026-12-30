import type { MutableRefObject } from "react"
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"

const { mockUseTranslation, mockUseMediaQuery } = vi.hoisted(() => ({
  mockUseTranslation: vi.fn(() => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  })),
  mockUseMediaQuery: vi.fn(() => false),
}))

vi.mock("react-i18next", () => ({
  useTranslation: mockUseTranslation,
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: mockUseMediaQuery }))

import { MapControls } from "@/components/map/MapControls"
import type { MapRef } from "react-map-gl/maplibre"

const nullMapRef = { current: null } as MutableRefObject<MapRef | null>

describe("MapControls", () => {
  it("renders the full control panel of buttons", () => {
    render(<MapControls mapRef={nullMapRef} />)
    expect(screen.getByRole("group", { name: "zoom.ariaLabel" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "zoom.in" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "zoom.out" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "controls.compass" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "controls.pitchToggle" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "zoom.reset" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "controls.fullscreen" })).toBeInTheDocument()
  })

  it("handles zoom clicks without a live map (null-safe)", async () => {
    const user = userEvent.setup()
    render(<MapControls mapRef={nullMapRef} />)
    await user.click(screen.getByRole("button", { name: "zoom.in" }))
    await user.click(screen.getByRole("button", { name: "zoom.out" }))
    expect(screen.getByRole("button", { name: "zoom.in" })).toBeInTheDocument()
  })

  it("keeps every map action safe when the map instance is unavailable", async () => {
    const user = userEvent.setup()
    const ref = {
      current: { getMap: vi.fn(() => null) },
    } as unknown as MutableRefObject<MapRef | null>
    render(<MapControls mapRef={ref} />)

    await user.click(screen.getByRole("button", { name: "zoom.in" }))
    await user.click(screen.getByRole("button", { name: "zoom.out" }))
    await user.click(screen.getByRole("button", { name: "controls.compass" }))
    await user.click(screen.getByRole("button", { name: "controls.pitchToggle" }))
    await user.click(screen.getByRole("button", { name: "zoom.reset" }))

    expect(ref.current?.getMap).toHaveBeenCalledTimes(6)
  })

  it("uses the map namespace and responsive media-query contracts", () => {
    mockUseTranslation.mockClear()
    mockUseMediaQuery.mockClear()
    render(<MapControls mapRef={nullMapRef} />)

    expect(mockUseTranslation).toHaveBeenCalledWith("map")
    expect(mockUseMediaQuery).toHaveBeenNthCalledWith(1, "(max-width: 640px)")
    expect(mockUseMediaQuery).toHaveBeenNthCalledWith(2, "(max-width: 380px), (max-height: 500px)")
  })

  it("toggles pitch, recenter, and fullscreen without crashing on a null map", async () => {
    const user = userEvent.setup()
    render(<MapControls mapRef={nullMapRef} />)
    await user.click(screen.getByRole("button", { name: "controls.pitchToggle" }))
    await user.click(screen.getByRole("button", { name: "zoom.reset" }))
    await user.click(screen.getByRole("button", { name: "controls.fullscreen" }))
    expect(screen.getByRole("button", { name: "controls.pitchToggle" })).toBeInTheDocument()
  })

  it("toggles a restored flat viewport to 3D on the first click", async () => {
    const user = userEvent.setup()
    let pitch = 0
    const map = {
      easeTo: vi.fn((opts?: { pitch?: number }) => {
        if (typeof opts?.pitch === "number") pitch = opts.pitch
      }),
      getPitch: vi.fn(() => pitch),
      on: vi.fn(),
      off: vi.fn(),
    }
    const ref = {
      current: { getMap: vi.fn(() => map) },
    } as unknown as MutableRefObject<MapRef | null>
    render(<MapControls mapRef={ref} initialPitch={0} />)

    const pitchButton = screen.getByRole("button", { name: "controls.pitchToggle" })
    await user.click(pitchButton)

    expect(map.easeTo).toHaveBeenNthCalledWith(1, { pitch: 45, duration: 400 })
    expect(pitchButton.querySelector("svg")).toHaveClass("lucide-map")

    await user.click(pitchButton)

    expect(map.easeTo).toHaveBeenNthCalledWith(2, { pitch: 0, duration: 400 })
    expect(pitchButton.querySelector("svg")).toHaveClass("lucide-box")
  })

  it("uses zero-duration camera transitions when prefers-reduced-motion is enabled", async () => {
    const user = userEvent.setup()
    const map = {
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      easeTo: vi.fn(),
      flyTo: vi.fn(),
      getPitch: vi.fn(() => 45),
      on: vi.fn(),
      off: vi.fn(),
    }
    const ref = {
      current: { getMap: vi.fn(() => map) },
    } as unknown as MutableRefObject<MapRef | null>
    mockUseMediaQuery.mockImplementation(
      (query?: string) => query === "(prefers-reduced-motion: reduce)"
    )

    try {
      render(<MapControls mapRef={ref} />)
      await user.click(screen.getByRole("button", { name: "zoom.in" }))
      await user.click(screen.getByRole("button", { name: "zoom.out" }))
      await user.click(screen.getByRole("button", { name: "controls.compass" }))
      await user.click(screen.getByRole("button", { name: "controls.pitchToggle" }))
      await user.click(screen.getByRole("button", { name: "zoom.reset" }))

      expect(map.zoomIn).toHaveBeenCalledExactlyOnceWith({ duration: 0 })
      expect(map.zoomOut).toHaveBeenCalledExactlyOnceWith({ duration: 0 })
      expect(map.easeTo).toHaveBeenNthCalledWith(1, { bearing: 0, duration: 0 })
      expect(map.easeTo).toHaveBeenNthCalledWith(2, { pitch: 0, duration: 0 })
      expect(map.flyTo).toHaveBeenCalledWith(expect.objectContaining({ duration: 0 }))
    } finally {
      mockUseMediaQuery.mockImplementation(() => false)
    }
  })

  it("syncs the 3D toggle button when the map pitch changes externally", async () => {
    const user = userEvent.setup()
    let pitch = 45
    const listeners = new Map<string, Set<() => void>>()
    const map = {
      getPitch: vi.fn(() => pitch),
      on: vi.fn((event: string, handler: () => void) => {
        const set = listeners.get(event) ?? new Set<() => void>()
        set.add(handler)
        listeners.set(event, set)
      }),
      off: vi.fn((event: string, handler: () => void) => {
        listeners.get(event)?.delete(handler)
      }),
      easeTo: vi.fn(),
    }
    const ref = {
      current: { getMap: vi.fn(() => map) },
    } as unknown as MutableRefObject<MapRef | null>
    const { unmount } = render(<MapControls mapRef={ref} initialPitch={45} />)

    const pitchButton = screen.getByRole("button", { name: "controls.pitchToggle" })
    pitch = 0
    act(() => {
      for (const handler of listeners.get("pitch") ?? []) handler()
    })
    expect(pitchButton).toHaveAttribute("aria-pressed", "false")

    pitch = 45
    act(() => {
      for (const handler of listeners.get("pitchend") ?? []) handler()
    })
    expect(pitchButton).toHaveAttribute("aria-pressed", "true")

    pitch = 0
    act(() => {
      for (const handler of listeners.get("pitch") ?? []) handler()
    })
    expect(pitchButton).toHaveAttribute("aria-pressed", "false")
    await user.click(pitchButton)
    expect(map.easeTo).toHaveBeenCalledWith({ pitch: 45, duration: 400 })

    unmount()
    expect(listeners.get("pitch")?.size).toBe(0)
    expect(listeners.get("pitchend")?.size).toBe(0)
  })

  it("keeps the initial 3D state when no live map is mounted", () => {
    render(<MapControls mapRef={nullMapRef} initialPitch={45} />)
    expect(screen.getByRole("button", { name: "controls.pitchToggle" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
  })
})
