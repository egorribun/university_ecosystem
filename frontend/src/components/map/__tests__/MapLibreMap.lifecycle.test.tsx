import { act, render, screen } from "@testing-library/react"
import * as maplibregl from "maplibre-gl"
import { createElement, type MutableRefObject } from "react"
import type { MapRef } from "react-map-gl/maplibre"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mapLifecycleState = vi.hoisted(() => ({
  mapContextCurrent: null as { getCanvas: () => HTMLCanvasElement } | null,
  controlProps: [] as Array<{ initialPitch?: number }>,
}))

vi.mock("react-map-gl/maplibre", async () => {
  const base = (await import("@/tests/helpers/mapGlMock")).mapGlMock()
  return {
    ...base,
    useMap: () => ({ current: mapLifecycleState.mapContextCurrent }),
  }
})

vi.mock("@/utils/deviceCapabilities", () => ({
  isLowPowerDevice: () => false,
}))

vi.mock("@/components/map/BuildingMarker", () => ({
  BuildingMarker: () => null,
}))

vi.mock("@/components/map/POIMarker", () => ({
  POIMarker: () => null,
}))

vi.mock("@/components/map/EventMarker", () => ({
  EventMarker: () => null,
}))

vi.mock("@/components/map/MapControls", () => ({
  MapControls: (props: { initialPitch?: number }) => {
    mapLifecycleState.controlProps.push(props)
    return null
  },
}))

vi.mock("@/components/map/WeatherParticles", () => ({
  WeatherParticles: () => createElement("div", { "data-testid": "weather-overlay-content" }),
}))

import { MapLibreMapComponent } from "@/components/map/MapLibreMap"

interface MapStub {
  loaded: ReturnType<typeof vi.fn<() => boolean>>
  resize: ReturnType<typeof vi.fn>
  setSky: ReturnType<typeof vi.fn>
  flyTo: ReturnType<typeof vi.fn>
  easeTo: ReturnType<typeof vi.fn>
  once: ReturnType<typeof vi.fn>
  off?: ReturnType<typeof vi.fn>
  mapRef: MutableRefObject<MapRef | null>
}

function createMapStub(options: { includeOff?: boolean; loaded?: boolean } = {}): MapStub {
  const { includeOff = true, loaded: initialLoaded = true } = options
  const loaded = vi.fn(() => initialLoaded)
  const resize = vi.fn()
  const setSky = vi.fn()
  const flyTo = vi.fn()
  const easeTo = vi.fn()
  const once = vi.fn()
  const off = includeOff ? vi.fn() : undefined

  const mapInstance: maplibregl.Map = Object.assign(Object.create(maplibregl.Map.prototype), {
    loaded,
    resize,
    setSky,
    flyTo,
    once,
    getCenter: vi.fn(() => ({ lat: 55.7, lng: 37.8 })),
    getZoom: vi.fn(() => 16),
    getPitch: vi.fn(() => 45),
    getBearing: vi.fn(() => 0),
  })
  Object.defineProperty(mapInstance, "off", {
    value: off,
    configurable: true,
    writable: true,
  })

  const refInstance: MapRef = Object.assign(Object.create(maplibregl.Map.prototype), {
    getMap: () => mapInstance,
    easeTo,
  })

  return {
    loaded,
    resize,
    setSky,
    flyTo,
    easeTo,
    once,
    off,
    mapRef: { current: refInstance },
  }
}

const baseProps = {
  selectedBuilding: null,
  activeCategory: "all" as const,
  highlightedBuilding: null,
  onSelectBuilding: vi.fn(),
  onDeselectBuilding: vi.fn(),
}

describe("MapLibreMap lifecycle", () => {
  beforeEach(() => {
    mapLifecycleState.mapContextCurrent = null
    mapLifecycleState.controlProps.length = 0
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("attaches the weather overlay once useMap supplies a canvas after mount and removes it on unmount", () => {
    const container = document.createElement("div")
    const canvas = document.createElement("canvas")
    const marker = document.createElement("div")
    container.append(canvas, marker)
    document.body.append(container)

    try {
      const { rerender, unmount } = render(
        <MapLibreMapComponent {...baseProps} weatherCondition="rain" />
      )

      expect(canvas.nextElementSibling).toBe(marker)
      expect(screen.queryByTestId("weather-overlay-content")).not.toBeInTheDocument()

      mapLifecycleState.mapContextCurrent = { getCanvas: () => canvas }
      rerender(<MapLibreMapComponent {...baseProps} weatherCondition="rain" />)

      const overlayHost = canvas.nextElementSibling
      expect(overlayHost).not.toBe(marker)
      expect(overlayHost?.nextElementSibling).toBe(marker)
      expect(overlayHost).toContainElement(screen.getByTestId("weather-overlay-content"))

      unmount()
      expect(canvas.nextElementSibling).toBe(marker)
      expect(screen.queryByTestId("weather-overlay-content")).not.toBeInTheDocument()
    } finally {
      container.remove()
    }
  })

  it("applies sky only once when map load fires repeatedly before unmount", () => {
    let latestFrame: FrameRequestCallback | undefined
    let frameCounter = 0
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      latestFrame = callback
      frameCounter += 1
      return frameCounter
    })

    let loadHandler: (() => void) | undefined
    const stub = createMapStub({ loaded: false })
    stub.once.mockImplementation((event: string, handler: () => void) => {
      if (event === "load") loadHandler = handler
    })

    const { unmount } = render(<MapLibreMapComponent {...baseProps} mapRef={stub.mapRef} />)

    act(() => {
      latestFrame?.(0)
    })
    expect(loadHandler).toBeDefined()

    act(() => {
      loadHandler?.()
    })

    expect(stub.setSky).toHaveBeenCalledTimes(1)

    act(() => {
      loadHandler?.()
      latestFrame?.(16)
    })
    expect(stub.setSky).toHaveBeenCalledTimes(1)

    unmount()
  })

  it("completes readiness cleanly when the map exposes once without off", () => {
    let latestFrame: FrameRequestCallback | undefined
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      latestFrame = callback
      return 1
    })

    let loadHandler: (() => void) | undefined
    const stub = createMapStub({ includeOff: false, loaded: false })
    stub.once.mockImplementation((event: string, handler: () => void) => {
      if (event === "load") loadHandler = handler
    })

    render(<MapLibreMapComponent {...baseProps} mapRef={stub.mapRef} />)
    act(() => {
      latestFrame?.(0)
    })
    expect(loadHandler).toBeDefined()

    expect(() => {
      act(() => {
        loadHandler?.()
      })
    }).not.toThrow()

    expect(stub.resize).toHaveBeenCalledOnce()
    expect(stub.setSky).toHaveBeenCalledOnce()
  })

  it("forwards restored viewport pitch and falls back to default pitch when null", () => {
    const stub = createMapStub()
    const restoredViewport = {
      longitude: 37.8,
      latitude: 55.7,
      zoom: 17,
      pitch: 30,
      bearing: 90,
    }

    const { rerender } = render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={stub.mapRef}
        urlInitialViewport={restoredViewport}
      />
    )
    expect(mapLifecycleState.controlProps.at(-1)?.initialPitch).toBe(30)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={stub.mapRef} urlInitialViewport={null} />)
    expect(mapLifecycleState.controlProps.at(-1)?.initialPitch).toBe(45)
  })
})
