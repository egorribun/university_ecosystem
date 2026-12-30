import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { StrictMode, createElement, useState, type ReactNode } from "react"
import type { MapRef } from "react-map-gl/maplibre"
import {
  CAMPUS_AREA_BOUNDS,
  CAMPUS_COORDINATES,
  CAMPUS_DETAIL_ZOOM,
  CAMPUS_MIN_ZOOM,
} from "@/constants/campus"
import { getCampusBuildings, type BuildingId } from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"
import type { MapPlace } from "@/features/map/place"

const translationState = vi.hoisted(() => ({
  language: "en",
  resolvedLanguage: "en" as string | undefined,
  namespaces: [] as string[],
}))
const deviceState = vi.hoisted(() => ({ lowPower: false }))
const renderedMapProps = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const renderedLayerProps = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const renderedMarkerProps = vi.hoisted(() => ({
  buildings: [] as Record<string, unknown>[],
  pois: [] as Record<string, unknown>[],
  events: [] as Record<string, unknown>[],
}))
const renderedOverlayProps = vi.hoisted(() => ({
  controls: [] as Record<string, unknown>[],
  weather: [] as Record<string, unknown>[],
}))
/** The map react-map-gl's `useMap` hands to children of `<Map>`. */
const mapContext = vi.hoisted(() => ({
  current: null as { getCanvas: () => HTMLCanvasElement } | null,
}))

vi.mock("react-map-gl/maplibre", async () => {
  const base = (await import("@/tests/helpers/mapGlMock")).mapGlMock()
  const invoke = (callback: unknown, ...args: unknown[]) => {
    if (typeof callback === "function") callback(...args)
  }
  const MapWithEvents = (props: Record<string, unknown>) => {
    renderedMapProps.current = props
    const { children, onClick, onMoveEnd } = props
    return createElement(
      "div",
      null,
      createElement(
        "button",
        { type: "button", "data-testid": "map-click", onClick: () => invoke(onClick) },
        "map click"
      ),
      createElement(
        "button",
        {
          type: "button",
          "data-testid": "map-move-end",
          onClick: () => invoke(onMoveEnd, { originalEvent: { type: "mouse" } }),
        },
        "map move"
      ),
      createElement(
        "button",
        {
          type: "button",
          "data-testid": "map-move-end-programmatic",
          onClick: () => invoke(onMoveEnd, {}),
        },
        "programmatic move"
      ),
      children as ReactNode
    )
  }
  const Layer = (props: Record<string, unknown>) => {
    renderedLayerProps.current = props
    return null
  }
  return { ...base, Map: MapWithEvents, Layer, useMap: () => ({ current: mapContext.current }) }
})
vi.mock("react-i18next", () => ({
  useTranslation: (namespace: string) => {
    translationState.namespaces.push(namespace)
    return {
      t: (key: string) => key,
      i18n: {
        language: translationState.language,
        resolvedLanguage: translationState.resolvedLanguage,
        changeLanguage: () => Promise.resolve(),
      },
    }
  },
}))
vi.mock("@/utils/deviceCapabilities", () => ({
  isLowPowerDevice: () => deviceState.lowPower,
}))
// Stub the heavy child components so this test isolates MapLibreMap's own logic
// (rAF poll, cinematic intro, easeTo, sky-update). Their internals are covered
// by their own tests.
vi.mock("@/components/map/BuildingMarker", () => ({
  BuildingMarker: (props: Record<string, unknown>) => {
    renderedMarkerProps.buildings.push(props)
    const building = props.building as { letter: string }
    const invoke = (callback: unknown) => {
      if (typeof callback === "function") callback()
    }
    return createElement(
      "div",
      null,
      createElement(
        "button",
        {
          type: "button",
          "data-testid": `building-open-${building.letter}`,
          onClick: () => invoke(props.onPopupOpen),
        },
        "building open"
      ),
      createElement(
        "button",
        {
          type: "button",
          "data-testid": `building-close-${building.letter}`,
          onClick: () => invoke(props.onPopupClose),
        },
        "building close"
      ),
      props.isPopupOpen
        ? createElement(
            "div",
            { className: "maplibregl-popup" },
            createElement(
              "button",
              {
                type: "button",
                "data-testid": `building-popup-close-${building.letter}`,
                onClick: () => {
                  const activeElement = document.activeElement
                  if (
                    activeElement instanceof HTMLElement &&
                    activeElement.closest(".maplibregl-popup") !== null
                  ) {
                    activeElement.blur()
                  }
                  invoke(props.onPopupClose)
                },
              },
              "close"
            )
          )
        : null
    )
  },
}))
vi.mock("@/components/map/POIMarker", () => ({
  POIMarker: (props: Record<string, unknown>) => {
    renderedMarkerProps.pois.push(props)
    const invoke = (callback: unknown) => {
      if (typeof callback === "function") callback()
    }
    return createElement(
      "div",
      null,
      createElement(
        "button",
        { type: "button", "data-testid": "poi-open", onClick: () => invoke(props.onPopupOpen) },
        "poi open"
      ),
      createElement(
        "button",
        { type: "button", "data-testid": "poi-close", onClick: () => invoke(props.onPopupClose) },
        "poi close"
      ),
      props.isPopupOpen
        ? createElement(
            "div",
            { className: "maplibregl-popup" },
            createElement(
              "button",
              {
                type: "button",
                "data-testid": "poi-popup-close",
                onClick: () => {
                  const activeElement = document.activeElement
                  if (
                    activeElement instanceof HTMLElement &&
                    activeElement.closest(".maplibregl-popup") !== null
                  ) {
                    activeElement.blur()
                  }
                  invoke(props.onPopupClose)
                },
              },
              "close"
            )
          )
        : null
    )
  },
}))
vi.mock("@/components/map/EventMarker", () => ({
  EventMarker: (props: Record<string, unknown>) => {
    renderedMarkerProps.events.push(props)
    const invoke = (callback: unknown) => {
      if (typeof callback === "function") callback()
    }
    return createElement(
      "div",
      null,
      createElement(
        "button",
        { type: "button", "data-testid": "event-open", onClick: () => invoke(props.onPopupOpen) },
        "event open"
      ),
      createElement(
        "button",
        { type: "button", "data-testid": "event-close", onClick: () => invoke(props.onPopupClose) },
        "event close"
      ),
      props.isPopupOpen
        ? createElement(
            "div",
            { className: "maplibregl-popup" },
            createElement(
              "button",
              {
                type: "button",
                "data-testid": "event-popup-close",
                onClick: () => {
                  const activeElement = document.activeElement
                  if (
                    activeElement instanceof HTMLElement &&
                    activeElement.closest(".maplibregl-popup") !== null
                  ) {
                    activeElement.blur()
                  }
                  invoke(props.onPopupClose)
                },
              },
              "close"
            )
          )
        : null
    )
  },
}))
vi.mock("@/components/map/MapControls", () => ({
  MapControls: (props: Record<string, unknown>) => {
    renderedOverlayProps.controls.push(props)
    return null
  },
}))
vi.mock("@/components/map/WeatherParticles", () => ({
  WeatherParticles: (props: Record<string, unknown>) => {
    renderedOverlayProps.weather.push(props)
    return createElement("div", { "data-testid": "weather-particles" })
  },
}))

let MapLibreMapComponent: (typeof import("@/components/map/MapLibreMap"))["MapLibreMapComponent"]
let getMapPixelRatio: (typeof import("@/components/map/MapLibreMap"))["getMapPixelRatio"]
let shouldPlayCampusIntro: (typeof import("@/components/map/MapLibreMap"))["shouldPlayCampusIntro"]
let MAX_MAP_PIXEL_RATIO: number
let CAMPUS_INTRO_DURATION_MS: number

type MockMap = {
  loaded: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
  setSky: ReturnType<typeof vi.fn>
  jumpTo: ReturnType<typeof vi.fn>
  flyTo: ReturnType<typeof vi.fn>
  getCenter: ReturnType<typeof vi.fn>
  getZoom: ReturnType<typeof vi.fn>
  getPitch: ReturnType<typeof vi.fn>
  getBearing: ReturnType<typeof vi.fn>
  project: ReturnType<typeof vi.fn>
}

function makeMap(): MockMap {
  return {
    loaded: vi.fn(() => true),
    resize: vi.fn(),
    setSky: vi.fn(),
    jumpTo: vi.fn(),
    flyTo: vi.fn(),
    getCenter: vi.fn(() => ({ lat: 55.7, lng: 37.8 })),
    getZoom: vi.fn(() => 16),
    getPitch: vi.fn(() => 45),
    getBearing: vi.fn(() => 0),
    project: vi.fn(([longitude, latitude]: [number, number]) => ({
      x: longitude * 10_000,
      y: latitude * 10_000,
    })),
  }
}

function makeRef(map: MockMap) {
  return { current: { getMap: () => map, easeTo: vi.fn() } as unknown as MapRef }
}

function latestBy<T extends Record<string, unknown>>(
  values: readonly T[],
  predicate: (value: T) => boolean
) {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index]
    if (value && predicate(value)) return value
  }
  return undefined
}

function latestBuilding(letter: string) {
  return latestBy(
    renderedMarkerProps.buildings,
    (props) => (props.building as { letter: string }).letter === letter
  )
}

function latestPoi(id: string) {
  return latestBy(renderedMarkerProps.pois, (props) => (props.poi as { id: string }).id === id)
}

function latestEvent(id: string) {
  return latestBy(renderedMarkerProps.events, (props) => (props.event as { id: string }).id === id)
}

function currentMoveEndHandler() {
  return renderedMapProps.current.onMoveEnd as (event: { originalEvent?: unknown }) => void
}

function currentMoveStartHandler() {
  return renderedMapProps.current.onMoveStart as (event: { originalEvent?: unknown }) => void
}

/** Hold readiness frames so a test decides when the map is seen as loaded. */
function captureReadinessFrames() {
  let pendingFrame: FrameRequestCallback | undefined
  const spies = [
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      pendingFrame = callback
      return 1
    }),
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined),
  ]
  return {
    runFrame: () => act(() => pendingFrame?.(0)),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  }
}

/** A reader who asked for less motion, for one test: the spy is restored when
 *  the test finishes, also when it fails. */
function preferReducedMotion() {
  const spy = vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList
  )
  onTestFinished(() => spy.mockRestore())
}

const CAMPUS_INTRO_FLIGHT = {
  center: [37.81478, 55.7144],
  zoom: 17,
  pitch: 45,
  bearing: 0,
  duration: 1200,
}

const CAMPUS_VIEW = { longitude: 37.81478, latitude: 55.7144, zoom: 17, pitch: 45, bearing: 0 }

const baseProps = {
  selectedBuilding: null,
  activeCategory: "all" as const,
  highlightedBuilding: null,
  onSelectBuilding: vi.fn(),
  onDeselectBuilding: vi.fn(),
}

// Both suites below mount the component, so loading it and restoring what a test
// changed belong to the file: either suite must pass when it runs first or alone.
let originalMatchMedia: any

beforeEach(async () => {
  originalMatchMedia = window.matchMedia
  deviceState.lowPower = false
  renderedMapProps.current = {}
  renderedLayerProps.current = {}
  renderedMarkerProps.buildings = []
  renderedMarkerProps.pois = []
  renderedMarkerProps.events = []
  renderedOverlayProps.controls = []
  renderedOverlayProps.weather = []
  mapContext.current = null
  translationState.language = "en"
  translationState.namespaces = []
  vi.resetModules()
  ;({
    MapLibreMapComponent,
    getMapPixelRatio,
    shouldPlayCampusIntro,
    MAX_MAP_PIXEL_RATIO,
    CAMPUS_INTRO_DURATION_MS,
  } = await import("@/components/map/MapLibreMap"))
})

afterEach(() => {
  window.matchMedia = originalMatchMedia
  translationState.language = "en"
  translationState.resolvedLanguage = "en"
})

describe("MapLibreMap", () => {
  it("starts the intro above the campus, zoomed out as far as the map goes", () => {
    render(<MapLibreMapComponent {...baseProps} />)

    expect(renderedMapProps.current.initialViewState).toEqual({
      longitude: 37.81478,
      latitude: 55.7144,
      zoom: 16.5,
      pitch: 0,
      bearing: -20,
    })
    expect(renderedMapProps.current.mapStyle).toBe("https://tiles.openfreemap.org/styles/bright")
    expect(renderedLayerProps.current).toEqual({
      id: "3d-buildings-generic",
      type: "fill-extrusion",
      source: "openmaptiles",
      "source-layer": "building",
      minzoom: 15,
      paint: {
        "fill-extrusion-color": [
          "interpolate",
          ["linear"],
          ["get", "render_height"],
          0,
          "#d6d3d1",
          50,
          "#a8a29e",
          100,
          "#78716c",
        ],
        "fill-extrusion-height": [
          "interpolate",
          ["linear"],
          ["zoom"],
          15,
          0,
          16,
          ["get", "render_height"],
        ],
        "fill-extrusion-base": ["get", "render_min_height"],
        "fill-extrusion-opacity": 0.5,
      },
    })
    expect(renderedMapProps.current.style).toEqual({
      width: "100%",
      height: "100%",
      minHeight: "inherit",
    })
    expect(renderedMapProps.current.attributionControl).toBe(false)
    expect(renderedMapProps.current.maxPitch).toBe(70)
    expect(renderedOverlayProps.controls).toHaveLength(0)
  })

  it("keeps the camera at campus scale: a zoom floor and the campus area", () => {
    render(<MapLibreMapComponent {...baseProps} />)

    // Half a level out from the detail zoom, so the campus view can still zoom
    // out, but not to where the markers pile up.
    expect(CAMPUS_MIN_ZOOM).toBe(CAMPUS_DETAIL_ZOOM - 0.5)
    expect(renderedMapProps.current.minZoom).toBe(CAMPUS_MIN_ZOOM)
    expect(CAMPUS_VIEW.zoom).toBeGreaterThan(CAMPUS_MIN_ZOOM)

    // The campus area, the range the map URL accepts: [west, south, east, north].
    expect(renderedMapProps.current.maxBounds).toEqual([37.7, 55.6, 37.9, 55.8])
    const { south, north, west, east } = CAMPUS_AREA_BOUNDS
    const coordinates = [
      [CAMPUS_COORDINATES.lat, CAMPUS_COORDINATES.lon],
      ...getCampusBuildings("en").map((building) => building.geoCoords),
      ...CAMPUS_POIS.map((poi) => poi.coords),
    ]
    expect(coordinates).toHaveLength(21)
    for (const [lat, lon] of coordinates) {
      expect(lat).toBeGreaterThan(south)
      expect(lat).toBeLessThan(north)
      expect(lon).toBeGreaterThan(west)
      expect(lon).toBeLessThan(east)
    }
  })
  it.each([
    [2.625, 2],
    [2, 2],
    [1.5, 1.5],
    [1, 1],
    [Number.NaN, 1],
    [0, 1],
    [undefined, 1],
  ])("caps the canvas pixel ratio for device ratio %s at %s", (device, expected) => {
    expect(getMapPixelRatio(device)).toBe(expected)
  })

  it("passes the capped device pixel ratio to MapLibre once at mount", () => {
    const original = window.devicePixelRatio
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2.625 })
    try {
      render(<MapLibreMapComponent {...baseProps} />)
      expect(renderedMapProps.current.pixelRatio).toBe(MAX_MAP_PIXEL_RATIO)
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: original })
    }
  })

  it("renders the map application container with the a11y keyboard hint", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)
    const application = screen.getByRole("application", { name: "a11y.mapContainer" })
    expect(application).toHaveAttribute("aria-roledescription", "a11y.mapRoleDescription")
    expect(screen.getByText("a11y.mapKeyboardHint")).toHaveClass("sr-only")
    expect(translationState.namespaces).toContain("map")
    expect(renderedOverlayProps.controls.length).toBeGreaterThan(0)
    expect(renderedOverlayProps.controls.every((props) => props.mapRef !== undefined)).toBe(true)
    const controlsPositioner = document.querySelector(".map-controls-positioner")
    expect(controlsPositioner).toHaveClass("absolute", "z-10", "map-controls-positioner")
    expect(controlsPositioner).not.toHaveAttribute("style")
    const attribution = screen.getByRole("link", { name: "© OpenStreetMap" })
    expect(attribution).toHaveAttribute("href", "https://www.openstreetmap.org/copyright")
    expect(attribution).toHaveAttribute("target", "_blank")
    expect(attribution).toHaveAttribute("rel", "noopener noreferrer")
    // Colours, surface and target size come from map.css, whose contrast
    // tokenContrast.test.ts holds at 4.5:1; no faded inline colour.
    expect(attribution).toHaveClass("map-attribution")
    expect(attribution).not.toHaveAttribute("style")
  })

  it("uses the dark map style without changing the MapLibre interaction contract", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} isDark />)

    expect(renderedMapProps.current.mapStyle).toBe("https://tiles.openfreemap.org/styles/dark")
    expect(renderedMapProps.current.attributionControl).toBe(false)
    expect(renderedMapProps.current.maxPitch).toBe(70)
  })

  it("contains gestures locally and does not retain a shared MapLibre instance", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    const region = screen.getByRole("application", { name: "a11y.mapContainer" })
    expect(region).toHaveStyle({ overscrollBehavior: "contain" })
    expect(renderedMapProps.current.reuseMaps).not.toBe(true)
    expect(renderedMapProps.current).not.toHaveProperty("trackResize")
  })

  it("assigns distinct deterministic offsets to collocated focusable markers", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    const poiOffset = (id: string) => {
      const marker = renderedMarkerProps.pois.find(
        (props) => (props.poi as { id: string }).id === id
      )
      return marker?.offset
    }

    expect(poiOffset("gorzdrav")).toEqual([0, 0])
    expect(poiOffset("fix-price")).toEqual([68, 0])
    // A shop a few metres away is on its own coordinate.
    expect(poiOffset("pyaterochka")).toEqual([0, 0])
  })

  it.each([
    [{ hasUrlViewport: false, prefersReducedMotion: false, lowPowerDevice: false }, true],
    [{ hasUrlViewport: true, prefersReducedMotion: false, lowPowerDevice: false }, false],
    [{ hasUrlViewport: false, prefersReducedMotion: true, lowPowerDevice: false }, false],
    [{ hasUrlViewport: false, prefersReducedMotion: false, lowPowerDevice: true }, false],
    [{ hasUrlViewport: true, prefersReducedMotion: true, lowPowerDevice: true }, false],
  ])("decides whether a visit plays the intro for %o", (conditions, expected) => {
    expect(shouldPlayCampusIntro(conditions)).toBe(expected)
  })

  it("flies in for one hero motion token", async () => {
    const { motion } = await import("@/theme/tokens")
    expect(CAMPUS_INTRO_DURATION_MS).toBe(motion.durationHero * 1000)
    expect(CAMPUS_INTRO_DURATION_MS).toBe(1200)
  })

  it("on map-ready resizes, sets the sky, and runs the campus fly-in intro", async () => {
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    const map = makeMap()
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} isDark={false} />)
    await waitFor(() => expect(map.resize).toHaveBeenCalled())
    expect(map.setSky).toHaveBeenCalledWith({
      "sky-color": "#87ceeb",
      "sky-horizon-blend": 0.3,
      "horizon-color": "#f0f4ff",
      "horizon-fog-blend": 0.8,
      "fog-color": "#e8edf5",
      "fog-ground-blend": 0.5,
    })
    expect(window.matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)")
    expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT)
    expect(map.jumpTo).not.toHaveBeenCalled()
  })

  it.each([
    ["dawn", { sky: "#fbbf24", horizon: "#fca5a5", fog: "#fef3c7" }],
    ["morning", { sky: "#87ceeb", horizon: "#f0f4ff", fog: "#e8edf5" }],
    ["dusk", { sky: "#f59e0b", horizon: "#a78bfa", fog: "#fde68a" }],
  ] as const)("applies the exact %s sky palette", async (timePeriod, colors) => {
    const map = makeMap()

    render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={makeRef(map)}
        isDark={false}
        timePeriod={timePeriod}
      />
    )

    await waitFor(() =>
      expect(map.setSky).toHaveBeenCalledWith({
        "sky-color": colors.sky,
        "sky-horizon-blend": 0.3,
        "horizon-color": colors.horizon,
        "horizon-fog-blend": 0.8,
        "fog-color": colors.fog,
        "fog-ground-blend": 0.5,
      })
    )
  })

  it("starts at a restored URL viewport without running the intro", async () => {
    const map = makeMap()
    render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={makeRef(map)}
        urlInitialViewport={{ longitude: 37.8, latitude: 55.7, zoom: 17, pitch: 30, bearing: 90 }}
      />
    )
    expect(renderedMapProps.current.initialViewState).toEqual({
      longitude: 37.8,
      latitude: 55.7,
      zoom: 17,
      pitch: 30,
      bearing: 90,
    })
    await waitFor(() => expect(map.resize).toHaveBeenCalled())
    expect(map.jumpTo).not.toHaveBeenCalled()
    expect(map.flyTo).not.toHaveBeenCalled()
  })

  it("preserves a gesture made before a restored map finishes loading", () => {
    let frame: FrameRequestCallback | undefined
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        frame = callback
        return 7
      })
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    const map = makeMap()
    const onMapMoveEnd = vi.fn()
    const viewport = { longitude: 37.8, latitude: 55.7, zoom: 17, pitch: 30, bearing: 90 }
    let zoom = viewport.zoom
    map.loaded.mockReturnValue(false)
    map.getZoom.mockImplementation(() => zoom)
    map.getPitch.mockReturnValue(viewport.pitch)
    map.getBearing.mockReturnValue(viewport.bearing)
    map.jumpTo.mockImplementation(({ zoom: nextZoom }: { zoom: number }) => {
      zoom = nextZoom
      currentMoveEndHandler()({})
    })

    try {
      render(
        <MapLibreMapComponent
          {...baseProps}
          mapRef={makeRef(map)}
          onMapMoveEnd={onMapMoveEnd}
          urlInitialViewport={viewport}
        />
      )
      expect(renderedMapProps.current.initialViewState).toEqual(viewport)

      act(() => frame?.(0))
      expect(map.resize).not.toHaveBeenCalled()

      zoom = 18.6
      act(() => currentMoveEndHandler()({ originalEvent: { type: "touchend" } }))
      expect(onMapMoveEnd).toHaveBeenLastCalledWith({ ...viewport, zoom: 18.6 })

      map.loaded.mockReturnValue(true)
      act(() => frame?.(0))

      expect(map.resize).toHaveBeenCalledOnce()
      expect(map.setSky).toHaveBeenCalledOnce()
      expect(zoom).toBe(18.6)
      expect(onMapMoveEnd).toHaveBeenCalledTimes(1)
      expect(map.flyTo).not.toHaveBeenCalled()
    } finally {
      requestFrame.mockRestore()
      cancelFrame.mockRestore()
    }
  })

  it("passes a restored flat viewport pitch to its controls", () => {
    const map = makeMap()
    const mapRef = makeRef(map)
    render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={mapRef}
        urlInitialViewport={{ longitude: 37.8, latitude: 55.7, zoom: 17, pitch: 0, bearing: 90 }}
      />
    )

    expect(renderedOverlayProps.controls.at(-1)).toEqual(
      expect.objectContaining({ mapRef, initialPitch: 0 })
    )
  })

  it("starts at the campus view without animation when the user prefers reduced motion", async () => {
    const map = makeMap()
    preferReducedMotion()

    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)

    expect(renderedMapProps.current.initialViewState).toEqual(CAMPUS_VIEW)
    await waitFor(() => expect(map.resize).toHaveBeenCalled())
    expect(map.flyTo).not.toHaveBeenCalled()
    expect(map.jumpTo).not.toHaveBeenCalled()
  })

  it("starts at the campus view without animation on an explicitly constrained device", async () => {
    deviceState.lowPower = true
    const map = makeMap()

    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)

    expect(renderedMapProps.current.initialViewState).toEqual(CAMPUS_VIEW)
    await waitFor(() => expect(map.resize).toHaveBeenCalled())
    expect(map.flyTo).not.toHaveBeenCalled()
    expect(map.jumpTo).not.toHaveBeenCalled()
  })

  it("decides the intro once at mount, not when the motion preference changes later", () => {
    const frames = captureReadinessFrames()
    const map = makeMap()
    map.loaded.mockReturnValue(false)
    try {
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)
      preferReducedMotion()
      map.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT)
    } finally {
      frames.restore()
    }
  })

  it("eases to the selected building when one is chosen", async () => {
    const map = makeMap()
    const ref = makeRef(map)
    const easeTo = (ref.current as unknown as { easeTo: ReturnType<typeof vi.fn> }).easeTo
    const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)
    expect(easeTo).not.toHaveBeenCalled()

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />)
    await waitFor(() =>
      expect(easeTo).toHaveBeenCalledWith({
        center: [37.81165, 55.71405],
        duration: 600,
      })
    )
  })

  it("eases immediately to the selected building when reduced motion is enabled", async () => {
    const map = makeMap()
    const ref = makeRef(map)
    const easeTo = (ref.current as unknown as { easeTo: ReturnType<typeof vi.fn> }).easeTo
    preferReducedMotion()

    const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)
    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />)

    await waitFor(() =>
      expect(easeTo).toHaveBeenCalledWith({
        center: [37.81165, 55.71405],
        duration: 0,
      })
    )
  })

  it("falls back to non-reduced motion when matchMedia is unavailable", async () => {
    window.matchMedia = undefined as unknown as typeof window.matchMedia
    const map = makeMap()
    const ref = makeRef(map)
    const easeTo = (ref.current as unknown as { easeTo: ReturnType<typeof vi.fn> }).easeTo

    const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)
    await waitFor(() => expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT))

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />)
    await waitFor(() =>
      expect(easeTo).toHaveBeenCalledWith({
        center: [37.81165, 55.71405],
        duration: 600,
      })
    )
  })

  it("does not dereference an absent map while a building is selected", () => {
    expect(() =>
      render(<MapLibreMapComponent {...baseProps} selectedBuilding="ГУК" />)
    ).not.toThrow()
  })

  it("re-applies the sky on theme change", async () => {
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callback(0)
        return 1
      })
    const map = makeMap()
    const ref = makeRef(map)
    deviceState.lowPower = true
    try {
      const { rerender } = render(
        <MapLibreMapComponent {...baseProps} mapRef={ref} isDark={false} />
      )
      await waitFor(() => expect(map.setSky).toHaveBeenCalled())
      map.setSky.mockClear()
      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} isDark={true} timePeriod="dawn" />)
      await waitFor(() =>
        expect(map.setSky).toHaveBeenCalledWith({
          "sky-color": "#100f0e",
          "sky-horizon-blend": 0.3,
          "horizon-color": "#1a1917",
          "horizon-fog-blend": 0.8,
          "fog-color": "#1a1917",
          "fog-ground-blend": 0.5,
        })
      )
      expect(map.resize).toHaveBeenCalledTimes(1)
      expect(map.jumpTo).not.toHaveBeenCalled()
      expect(map.flyTo).not.toHaveBeenCalled()
    } finally {
      requestFrame.mockRestore()
    }
  })

  it("updates the sky before a pending readiness frame executes", () => {
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    const map = makeMap()
    const ref = makeRef(map)

    try {
      const { rerender } = render(
        <MapLibreMapComponent {...baseProps} mapRef={ref} isDark={false} />
      )
      expect(map.setSky).toHaveBeenCalledWith({
        "sky-color": "#87ceeb",
        "sky-horizon-blend": 0.3,
        "horizon-color": "#f0f4ff",
        "horizon-fog-blend": 0.8,
        "fog-color": "#e8edf5",
        "fog-ground-blend": 0.5,
      })

      map.setSky.mockClear()
      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} isDark timePeriod="night" />)
      expect(map.setSky).toHaveBeenCalledWith({
        "sky-color": "#100f0e",
        "sky-horizon-blend": 0.3,
        "horizon-color": "#1a1917",
        "horizon-fog-blend": 0.8,
        "fog-color": "#1a1917",
        "fog-ground-blend": 0.5,
      })
    } finally {
      requestFrame.mockRestore()
    }
  })

  it("recomputes the exact building set when the active category changes", () => {
    const { rerender } = render(<MapLibreMapComponent {...baseProps} />)
    expect(
      new Set(
        renderedMarkerProps.buildings.map((props) => (props.building as { letter: string }).letter)
      ).size
    ).toBe(9)

    renderedMarkerProps.buildings = []
    rerender(
      <MapLibreMapComponent
        {...baseProps}
        activeCategory={"sports" as typeof baseProps.activeCategory}
      />
    )

    expect(
      renderedMarkerProps.buildings.map((props) => (props.building as { letter: string }).letter)
    ).toEqual(["Б", "СК"])
  })

  it("recomputes localized building data when the resolved language changes", () => {
    const { rerender } = render(<MapLibreMapComponent {...baseProps} />)
    expect((latestBuilding("ГУК")?.building as { name: string }).name).toBe("Main Building (GUK)")

    translationState.resolvedLanguage = "ru"
    renderedMarkerProps.buildings = []
    rerender(<MapLibreMapComponent {...baseProps} />)

    expect((latestBuilding("ГУК")?.building as { name: string }).name).toBe(
      "Главный учебный корпус (ГУК)"
    )
  })

  it("counts repeated events per building and recomputes counts after updates", () => {
    const firstEvent = {
      id: "event-1",
      buildingId: "ГУК",
      geoCoords: [55.71405, 37.81165],
    } as never
    const secondEvent = {
      id: "event-2",
      buildingId: "ГУК",
      geoCoords: [55.71405, 37.81165],
    } as never
    const { rerender } = render(<MapLibreMapComponent {...baseProps} mapEvents={[firstEvent]} />)
    expect(latestBuilding("ГУК")?.eventCount).toBe(1)
    expect(latestBuilding("ПА")?.eventCount).toBe(0)

    renderedMarkerProps.buildings = []
    rerender(<MapLibreMapComponent {...baseProps} mapEvents={[firstEvent, secondEvent]} />)

    expect(latestBuilding("ГУК")?.eventCount).toBe(2)
    expect(latestBuilding("ПА")?.eventCount).toBe(0)
  })

  it("places async map events beside their building without touching the camera", async () => {
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callback(0)
        return 1
      })
    const map = makeMap()
    const ref = makeRef(map)
    const event = {
      id: "late-event",
      buildingId: "ГУК",
      geoCoords: [55.71405, 37.81165],
    } as never

    try {
      const { rerender } = render(
        <MapLibreMapComponent {...baseProps} mapRef={ref} mapEvents={[]} />
      )
      await waitFor(() => expect(map.resize).toHaveBeenCalledTimes(1))
      renderedMarkerProps.events = []

      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} mapEvents={[event]} />)
      expect(latestEvent("late-event")?.offset).toEqual([68, 0])
      expect(latestBuilding("ГУК")?.offset).toEqual([0, 0])
      expect(map.resize).toHaveBeenCalledTimes(1)
      expect(map.project).not.toHaveBeenCalled()
    } finally {
      requestFrame.mockRestore()
    }
  })

  it("resizes each new map instance once", () => {
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callback(0)
        return 1
      })
    const firstMap = makeMap()
    const secondMap = makeMap()
    const sharedRef = makeRef(firstMap)
    const event = {
      id: "replacement-event",
      buildingId: "ГУК",
      geoCoords: [45.6, 12.3],
    } as never

    try {
      const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={sharedRef} />)
      expect(firstMap.resize).toHaveBeenCalledTimes(1)
      rerender(<MapLibreMapComponent {...baseProps} mapRef={sharedRef} mapEvents={[event]} />)
      expect(firstMap.resize).toHaveBeenCalledTimes(1)

      // A theme change reruns the readiness check; it resizes an instance it
      // has not seen yet, and only once.
      sharedRef.current = makeRef(secondMap).current
      rerender(
        <MapLibreMapComponent {...baseProps} mapRef={sharedRef} mapEvents={[event]} isDark />
      )
      expect(secondMap.resize).toHaveBeenCalledTimes(1)
      rerender(<MapLibreMapComponent {...baseProps} mapRef={sharedRef} />)
      expect(secondMap.resize).toHaveBeenCalledTimes(1)
      expect(secondMap.setSky).toHaveBeenCalled()
      expect(firstMap.resize).toHaveBeenCalledTimes(1)
    } finally {
      requestFrame.mockRestore()
    }
  })

  it("marks a map initialized only after its first resize succeeds", () => {
    let frame: FrameRequestCallback | undefined
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        frame = callback
        return 1
      })
    const map = makeMap()
    map.resize.mockImplementationOnce(() => {
      throw new Error("resize failed")
    })
    const ref = makeRef(map)
    const event = {
      id: "retry-event",
      buildingId: "ГУК",
      geoCoords: [45.6, 12.3],
    } as never

    try {
      const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)
      expect(() => act(() => frame?.(0))).toThrow("resize failed")
      expect(map.resize).toHaveBeenCalledTimes(1)
      act(() => frame?.(0))
      expect(map.resize).toHaveBeenCalledTimes(2)
      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} mapEvents={[event]} />)
      act(() => frame?.(0))
      expect(map.resize).toHaveBeenCalledTimes(2)
      expect(latestEvent("retry-event")?.offset).toEqual([0, 0])
    } finally {
      requestFrame.mockRestore()
    }
  })

  it("does not resize the same instance twice when StrictMode repeats effects", () => {
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callback(0)
        return 1
      })
    const map = makeMap()
    try {
      render(
        <StrictMode>
          <MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />
        </StrictMode>
      )
      expect(map.resize).toHaveBeenCalledTimes(1)
    } finally {
      requestFrame.mockRestore()
    }
  })

  it("glues buildings and lone POIs to their coordinates and fans out shared ones", () => {
    const map = makeMap()
    const events = [
      { id: "guk-first", buildingId: "ГУК", geoCoords: [55.71405, 37.81165] },
      { id: "guk-second", buildingId: "ГУК", geoCoords: [55.71405, 37.81165] },
      { id: "elsewhere", buildingId: "ГУК", geoCoords: [45.6, 12.3] },
    ] as never

    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} mapEvents={events} />)

    for (const props of renderedMarkerProps.buildings) expect(props.offset).toEqual([0, 0])
    expect(latestPoi("canteen-guu")?.offset).toEqual([0, 0])
    expect(latestEvent("guk-first")?.offset).toEqual([68, 0])
    expect(latestEvent("guk-second")?.offset).toEqual([-68, 0])
    expect(latestEvent("elsewhere")?.offset).toEqual([0, 0])
    expect(map.project).not.toHaveBeenCalled()
  })

  it("keeps the same marker offsets through camera moves", () => {
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callback(0)
        return 1
      })
    const map = makeMap()
    const event = { id: "moving", buildingId: "ГУК", geoCoords: [55.71405, 37.81165] } as never
    try {
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} mapEvents={[event]} />)
      const renders = renderedMarkerProps.events.length
      const offset = latestEvent("moving")?.offset

      map.getZoom.mockReturnValue(14)
      map.getPitch.mockReturnValue(60)
      act(() => currentMoveStartHandler()({ originalEvent: { type: "wheel" } }))
      act(() => currentMoveEndHandler()({ originalEvent: { type: "wheel" } }))
      act(() => currentMoveEndHandler()({}))

      expect(renderedMarkerProps.events).toHaveLength(renders)
      expect(latestEvent("moving")?.offset).toBe(offset)
      expect(map.project).not.toHaveBeenCalled()
    } finally {
      requestFrame.mockRestore()
    }
  })

  it("keeps exactly one marker popup open and closes it on the map surface", () => {
    const onDeselectBuilding = vi.fn()
    render(
      <MapLibreMapComponent
        {...baseProps}
        onDeselectBuilding={onDeselectBuilding}
        mapRef={makeRef(makeMap())}
        weatherCondition="rain"
        mapEvents={[{ id: "event-1", buildingId: "ГУК", geoCoords: [55.71405, 37.81165] } as never]}
      />
    )

    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
    expect(latestPoi("gorzdrav")?.isPopupOpen).toBe(false)
    expect(latestEvent("event-1")?.isPopupOpen).toBe(false)
    expect(renderedOverlayProps.weather.length).toBeGreaterThan(0)
    expect(
      renderedOverlayProps.weather.every(
        (props) => props.condition === "rain" && props.isDark === false
      )
    ).toBe(true)

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)
    expect(latestBuilding("ПА")?.isPopupOpen).toBe(false)
    expect(onDeselectBuilding).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("map-click"))
    expect(onDeselectBuilding).toHaveBeenCalledTimes(1)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    fireEvent.click(screen.getByTestId("building-close-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)

    fireEvent.click(screen.getAllByTestId("poi-open")[0]!)
    expect(onDeselectBuilding).toHaveBeenCalledTimes(2)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
    fireEvent.click(screen.getAllByTestId("poi-close")[0]!)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)

    fireEvent.click(screen.getByTestId("event-open"))
    expect(onDeselectBuilding).toHaveBeenCalledTimes(3)
    expect(latestEvent("event-1")?.isPopupOpen).toBe(true)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
    fireEvent.click(screen.getByTestId("event-close"))
    expect(latestEvent("event-1")?.isPopupOpen).toBe(false)
  })

  it("closes an open POI popup on Escape dispatched on window", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    fireEvent.click(screen.getAllByTestId("poi-open")[0]!)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    act(() => {
      window.dispatchEvent(escapeEvent)
    })

    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
  })

  it("restores focus to the POI trigger when Escape closes a popup from inside it", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    const poiOpenButton = screen.getAllByTestId("poi-open")[0]!
    poiOpenButton.focus()
    fireEvent.click(poiOpenButton)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    })
    act(() => {
      popupCloseButton.dispatchEvent(escapeEvent)
    })

    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
    expect(poiOpenButton).toHaveFocus()
  })

  it("restores trigger focus on Escape from inside a POI popup even when document.activeElement is null", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    const poiOpenButton = screen.getAllByTestId("poi-open")[0]!
    poiOpenButton.focus()
    fireEvent.click(poiOpenButton)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    })
    const activeElementSpy = vi.spyOn(document, "activeElement", "get").mockReturnValue(null)
    try {
      act(() => {
        popupCloseButton.dispatchEvent(escapeEvent)
      })
    } finally {
      activeElementSpy.mockRestore()
    }

    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
    expect(poiOpenButton).toHaveFocus()
  })

  it("clears the saved trigger when opening a POI popup while document.activeElement is null", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    const poiOpenButton = screen.getAllByTestId("poi-open")[0]!
    poiOpenButton.focus()
    fireEvent.click(poiOpenButton)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const activeElementSpy = vi.spyOn(document, "activeElement", "get").mockReturnValue(null)
    try {
      fireEvent.click(poiOpenButton)
    } finally {
      activeElementSpy.mockRestore()
    }

    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    })
    act(() => {
      popupCloseButton.dispatchEvent(escapeEvent)
    })

    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
    expect(poiOpenButton).not.toHaveFocus()
  })

  it("does not refocus a previous marker when Escape closes a popup opened via requestedPlace", () => {
    const firstPoi = CAMPUS_POIS[0]!
    const secondPoi = CAMPUS_POIS[1]!
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} requestedPlace={null} />
    )

    const firstPoiButton = screen.getAllByTestId("poi-open")[0]!
    firstPoiButton.focus()
    fireEvent.click(firstPoiButton)
    expect(latestPoi(firstPoi.id)?.isPopupOpen).toBe(true)

    rerender(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        requestedPlace={{ kind: "poi", id: secondPoi.id, coords: secondPoi.coords }}
      />
    )
    expect(latestPoi(secondPoi.id)?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    })
    act(() => {
      popupCloseButton.dispatchEvent(escapeEvent)
    })

    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(latestPoi(secondPoi.id)?.isPopupOpen).toBe(false)
    expect(firstPoiButton).not.toHaveFocus()
  })

  it("restores focus to the POI trigger when closing the popup via its close button", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    const poiOpenButton = screen.getAllByTestId("poi-open")[0]!
    poiOpenButton.focus()
    fireEvent.click(poiOpenButton)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()
    fireEvent.click(popupCloseButton)

    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
    expect(poiOpenButton).toHaveFocus()
  })

  it("restores focus to the event trigger when closing the popup via its close button", () => {
    render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={makeRef(makeMap())}
        mapEvents={[{ id: "event-1", buildingId: "ГУК", geoCoords: [55.71405, 37.81165] } as never]}
      />
    )

    const eventOpenButton = screen.getByTestId("event-open")
    eventOpenButton.focus()
    fireEvent.click(eventOpenButton)
    expect(latestEvent("event-1")?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("event-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()
    fireEvent.click(popupCloseButton)

    expect(latestEvent("event-1")?.isPopupOpen).toBe(false)
    expect(eventOpenButton).toHaveFocus()
  })

  it("does not pull focus back to the POI marker when clicking the map background", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    const poiOpenButton = screen.getAllByTestId("poi-open")[0]!
    poiOpenButton.focus()
    fireEvent.click(poiOpenButton)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()
    popupCloseButton.blur()
    expect(document.activeElement).toBe(document.body)

    fireEvent.click(screen.getByTestId("map-click"))

    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
    expect(poiOpenButton).not.toHaveFocus()
    expect(document.activeElement).toBe(document.body)
  })

  it("does not refocus a previous marker when closing a popup opened via requestedPlace", () => {
    const firstPoi = CAMPUS_POIS[0]!
    const secondPoi = CAMPUS_POIS[1]!
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} requestedPlace={null} />
    )

    const firstPoiButton = screen.getAllByTestId("poi-open")[0]!
    firstPoiButton.focus()
    fireEvent.click(firstPoiButton)
    expect(latestPoi(firstPoi.id)?.isPopupOpen).toBe(true)

    rerender(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        requestedPlace={{ kind: "poi", id: secondPoi.id, coords: secondPoi.coords }}
      />
    )
    expect(latestPoi(secondPoi.id)?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()
    fireEvent.click(popupCloseButton)

    expect(latestPoi(secondPoi.id)?.isPopupOpen).toBe(false)
    expect(firstPoiButton).not.toHaveFocus()
  })

  it("keeps focus on an unrelated element outside the popup when the popup closes", () => {
    render(
      <div>
        <MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />
        <button type="button" data-testid="unrelated-control">
          unrelated
        </button>
      </div>
    )

    const poiOpenButton = screen.getAllByTestId("poi-open")[0]!
    poiOpenButton.focus()
    fireEvent.click(poiOpenButton)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    const unrelatedControl = screen.getByTestId("unrelated-control")
    unrelatedControl.focus()
    expect(unrelatedControl).toHaveFocus()

    fireEvent.click(screen.getByTestId("poi-popup-close"))

    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
    expect(unrelatedControl).toHaveFocus()
    expect(poiOpenButton).not.toHaveFocus()
  })

  it("closes an open event popup on Escape dispatched on document", () => {
    render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={makeRef(makeMap())}
        mapEvents={[{ id: "event-1", buildingId: "ГУК", geoCoords: [55.71405, 37.81165] } as never]}
      />
    )

    fireEvent.click(screen.getByTestId("event-open"))
    expect(latestEvent("event-1")?.isPopupOpen).toBe(true)

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    })
    act(() => {
      document.dispatchEvent(escapeEvent)
    })

    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(latestEvent("event-1")?.isPopupOpen).toBe(false)
  })

  it.each(["dialog", "alertdialog"] as const)(
    "keeps a POI popup open when Escape starts inside a %s",
    (role) => {
      render(
        <div>
          <MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />
          <div role={role}>
            <button type="button" data-testid="modal-button">
              close
            </button>
          </div>
        </div>
      )

      fireEvent.click(screen.getAllByTestId("poi-open")[0]!)
      expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

      const escapeEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
        bubbles: true,
      })
      act(() => {
        screen.getByTestId("modal-button").dispatchEvent(escapeEvent)
      })

      expect(escapeEvent.defaultPrevented).toBe(false)
      expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)
    }
  )

  it("keeps a POI popup open when Escape was already prevented", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    fireEvent.click(screen.getAllByTestId("poi-open")[0]!)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    })
    escapeEvent.preventDefault()
    act(() => {
      window.dispatchEvent(escapeEvent)
    })

    expect(escapeEvent.defaultPrevented).toBe(true)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)
  })

  it("keeps a building popup open on Escape dispatched on document", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    })
    act(() => {
      document.dispatchEvent(escapeEvent)
    })

    expect(escapeEvent.defaultPrevented).toBe(false)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)
  })

  it("keeps focus inside a building popup on Escape until the parent clears selectedBuilding", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    const buildingTrigger = screen.getByTestId("building-open-ГУК")
    buildingTrigger.focus()
    fireEvent.click(buildingTrigger)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("building-popup-close-ГУК")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const captured: { seen: boolean; defaultPrevented: boolean | null } = {
      seen: false,
      defaultPrevented: null,
    }
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        captured.seen = true
        captured.defaultPrevented = event.defaultPrevented
      }
    }
    document.addEventListener("keydown", handleDocumentKeyDown)
    try {
      const escapeEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
        bubbles: true,
      })
      act(() => {
        popupCloseButton.dispatchEvent(escapeEvent)
      })

      expect(captured.seen).toBe(true)
      expect(captured.defaultPrevented).toBe(false)
      expect(escapeEvent.defaultPrevented).toBe(false)
      expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)
      expect(popupCloseButton).toHaveFocus()
      expect(document.activeElement).not.toBe(document.body)

      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding={null} />)
      expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
      expect(buildingTrigger).toHaveFocus()
    } finally {
      document.removeEventListener("keydown", handleDocumentKeyDown)
    }
  })

  it("forwards selection and highlight state only to the matching building", () => {
    const onSelectBuilding = vi.fn()
    render(
      <MapLibreMapComponent
        {...baseProps}
        onSelectBuilding={onSelectBuilding}
        selectedBuilding="ГУК"
        highlightedBuilding="ПА"
      />
    )

    expect(latestBuilding("ГУК")).toEqual(
      expect.objectContaining({
        index: 0,
        isSelected: true,
        isHighlighted: false,
        onClick: onSelectBuilding,
      })
    )
    expect(latestBuilding("ПА")).toEqual(
      expect.objectContaining({ isSelected: false, isHighlighted: true })
    )
    expect(latestBuilding("ЛК")).toEqual(
      expect.objectContaining({ isSelected: false, isHighlighted: false })
    )
  })

  it("renders weather only when supplied and forwards the exact theme", () => {
    const { rerender } = render(<MapLibreMapComponent {...baseProps} />)
    expect(renderedOverlayProps.weather).toHaveLength(0)

    rerender(<MapLibreMapComponent {...baseProps} weatherCondition="snow" isDark />)
    expect(renderedOverlayProps.weather).toEqual([{ condition: "snow", isDark: true }])
  })

  it("draws weather between the map canvas and the markers MapLibre appends after it", () => {
    const canvasContainer = document.createElement("div")
    const canvas = document.createElement("canvas")
    const marker = document.createElement("div")
    canvasContainer.append(canvas, marker)
    document.body.append(canvasContainer)
    mapContext.current = { getCanvas: () => canvas }

    const { unmount } = render(<MapLibreMapComponent {...baseProps} weatherCondition="rain" />)

    const host = canvas.nextElementSibling
    expect(host).toHaveClass("map-imagery-overlay")
    expect(host?.nextElementSibling).toBe(marker)
    expect(host).toContainElement(screen.getByTestId("weather-particles"))

    unmount()
    expect(canvas.nextElementSibling).toBe(marker)
    canvasContainer.remove()
  })

  it("latches URL synchronization after user input and emits the complete camera", () => {
    const onMapMoveEnd = vi.fn()
    render(
      <MapLibreMapComponent
        {...baseProps}
        onMapMoveEnd={onMapMoveEnd}
        mapRef={makeRef(makeMap())}
      />
    )

    act(() => {
      currentMoveEndHandler()({})
    })
    expect(onMapMoveEnd).not.toHaveBeenCalled()
    act(() => {
      currentMoveEndHandler()({ originalEvent: { type: "mouse" } })
      currentMoveEndHandler()({})
    })

    expect(onMapMoveEnd).toHaveBeenCalledTimes(2)
    expect(onMapMoveEnd).toHaveBeenNthCalledWith(1, {
      zoom: 16,
      latitude: 55.7,
      longitude: 37.8,
      pitch: 45,
      bearing: 0,
    })
    expect(onMapMoveEnd).toHaveBeenNthCalledWith(2, {
      zoom: 16,
      latitude: 55.7,
      longitude: 37.8,
      pitch: 45,
      bearing: 0,
    })
  })

  it("latches URL synchronization on a user movestart when the last moveend has no DOM event", () => {
    const onMapMoveEnd = vi.fn()
    render(
      <MapLibreMapComponent
        {...baseProps}
        onMapMoveEnd={onMapMoveEnd}
        mapRef={makeRef(makeMap())}
      />
    )

    act(() => {
      currentMoveStartHandler()({})
      currentMoveEndHandler()({})
    })
    expect(onMapMoveEnd).not.toHaveBeenCalled()

    // A wheel that interrupts the intro: the intro's moveend arrives without
    // originalEvent after the wheel's movestart.
    act(() => {
      currentMoveStartHandler()({ originalEvent: { type: "wheel" } })
      currentMoveEndHandler()({})
    })
    expect(onMapMoveEnd).toHaveBeenCalledTimes(1)
    expect(onMapMoveEnd).toHaveBeenCalledWith(expect.objectContaining({ zoom: 16 }))
  })

  it("waits for the loaded map before it starts the intro", () => {
    const frames = captureReadinessFrames()
    const map = makeMap()
    map.loaded.mockReturnValue(false)
    try {
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)
      frames.runFrame()
      frames.runFrame()
      expect(map.flyTo).not.toHaveBeenCalled()

      map.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT)
    } finally {
      frames.restore()
    }
  })

  it("keeps a pending intro when marker data, theme and time of day change before loading", () => {
    const frames = captureReadinessFrames()
    const map = makeMap()
    const ref = makeRef(map)
    const event = { id: "refresh-event", buildingId: "ГУК", geoCoords: [45.6, 12.3] } as never
    map.loaded.mockReturnValue(false)
    try {
      const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)
      frames.runFrame()
      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} mapEvents={[event]} />)
      rerender(
        <MapLibreMapComponent
          {...baseProps}
          mapRef={ref}
          mapEvents={[event]}
          isDark
          timePeriod="dusk"
        />
      )
      frames.runFrame()
      expect(map.flyTo).not.toHaveBeenCalled()

      map.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT)
    } finally {
      frames.restore()
    }
  })

  it("neither cancels nor repeats a started intro when marker data refreshes", () => {
    const frames = captureReadinessFrames()
    const map = makeMap()
    const ref = makeRef(map)
    const event = { id: "refresh-event", buildingId: "ГУК", geoCoords: [45.6, 12.3] } as never
    try {
      const { rerender, unmount } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)
      frames.runFrame()
      expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT)

      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} mapEvents={[event]} />)
      frames.runFrame()
      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} mapEvents={[event]} isDark />)
      frames.runFrame()
      unmount()

      expect(map.flyTo).toHaveBeenCalledOnce()
      expect(map.jumpTo).not.toHaveBeenCalled()
    } finally {
      frames.restore()
    }
  })

  it("plays the intro once when StrictMode repeats its effects", () => {
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callback(0)
        return 1
      })
    const map = makeMap()
    try {
      render(
        <StrictMode>
          <MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />
        </StrictMode>
      )
      expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT)
    } finally {
      requestFrame.mockRestore()
    }
  })

  it("skips the intro when a gesture began before the map finished loading", () => {
    const frames = captureReadinessFrames()
    const map = makeMap()
    map.loaded.mockReturnValue(false)
    try {
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)
      act(() => currentMoveStartHandler()({ originalEvent: { type: "wheel" } }))
      map.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(map.resize).toHaveBeenCalled()
      expect(map.flyTo).not.toHaveBeenCalled()
      expect(map.jumpTo).not.toHaveBeenCalled()
    } finally {
      frames.restore()
    }
  })

  it("keeps the intro for a programmatic camera move before the map loaded", () => {
    const frames = captureReadinessFrames()
    const map = makeMap()
    map.loaded.mockReturnValue(false)
    try {
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)
      act(() => currentMoveStartHandler()({}))
      map.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT)
    } finally {
      frames.restore()
    }
  })

  it("skips the intro when a building was selected before the map finished loading", () => {
    const frames = captureReadinessFrames()
    const map = makeMap()
    const ref = makeRef(map)
    const easeTo = (ref.current as unknown as { easeTo: ReturnType<typeof vi.fn> }).easeTo
    map.loaded.mockReturnValue(false)
    try {
      const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)
      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />)
      expect(easeTo).toHaveBeenCalledOnce()
      map.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(map.resize).toHaveBeenCalled()
      expect(map.flyTo).not.toHaveBeenCalled()
    } finally {
      frames.restore()
    }
  })

  it("uses the latest URL synchronization callback after a rerender", () => {
    const firstCallback = vi.fn()
    const nextCallback = vi.fn()
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} onMapMoveEnd={firstCallback} mapRef={ref} />
    )

    rerender(<MapLibreMapComponent {...baseProps} onMapMoveEnd={nextCallback} mapRef={ref} />)
    act(() => {
      currentMoveEndHandler()({ originalEvent: { type: "mouse" } })
    })

    expect(firstCallback).not.toHaveBeenCalled()
    expect(nextCallback).toHaveBeenCalledWith({
      zoom: 16,
      latitude: 55.7,
      longitude: 37.8,
      pitch: 45,
      bearing: 0,
    })
  })

  it("keeps move-end safe when the map or callback is absent", () => {
    const emptyRef = { current: null } as React.MutableRefObject<MapRef | null>
    const onMapMoveEnd = vi.fn()
    const map = makeMap()
    const { rerender } = render(<MapLibreMapComponent {...baseProps} onMapMoveEnd={onMapMoveEnd} />)
    act(() => {
      currentMoveEndHandler()({ originalEvent: { type: "mouse" } })
    })
    expect(onMapMoveEnd).not.toHaveBeenCalled()

    rerender(<MapLibreMapComponent {...baseProps} onMapMoveEnd={onMapMoveEnd} mapRef={emptyRef} />)
    act(() => {
      currentMoveEndHandler()({ originalEvent: { type: "mouse" } })
    })
    expect(onMapMoveEnd).not.toHaveBeenCalled()

    rerender(
      <MapLibreMapComponent {...baseProps} onMapMoveEnd={onMapMoveEnd} mapRef={makeRef(map)} />
    )
    act(() => {
      currentMoveEndHandler()({ originalEvent: { type: "mouse" } })
    })
    expect(onMapMoveEnd).toHaveBeenCalledExactlyOnceWith({
      zoom: 16,
      latitude: 55.7,
      longitude: 37.8,
      pitch: 45,
      bearing: expect.any(Number),
    })
  })

  it("uses the base language and skips an unknown selected building", () => {
    translationState.resolvedLanguage = undefined
    translationState.language = "ru"
    const map = makeMap()
    const ref = makeRef(map)
    const easeTo = (ref.current as unknown as { easeTo: ReturnType<typeof vi.fn> }).easeTo

    render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        selectedBuilding={"missing-building" as never}
      />
    )

    expect((latestBuilding("ГУК")?.building as { name: string }).name).toBe(
      "Главный учебный корпус (ГУК)"
    )
    expect(easeTo).not.toHaveBeenCalled()
  })

  it("stops a pending map-readiness poll after unmount", () => {
    let pendingFrame: FrameRequestCallback | undefined
    let frameId = 0
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        pendingFrame = callback
        frameId += 1
        return frameId
      })
    const cancelAnimationFrame = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => undefined)

    try {
      const map = makeMap()
      map.loaded.mockReturnValue(false)
      const { unmount } = render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)
      act(() => {
        pendingFrame?.(0)
      })
      expect(requestAnimationFrame).toHaveBeenCalledTimes(2)
      expect(map.resize).not.toHaveBeenCalled()
      const loadedCallsBeforeUnmount = map.loaded.mock.calls.length
      unmount()
      act(() => {
        pendingFrame?.(0)
      })
      expect(map.loaded).toHaveBeenCalledTimes(loadedCallsBeforeUnmount)
      expect(cancelAnimationFrame).toHaveBeenCalledWith(2)
    } finally {
      requestAnimationFrame.mockRestore()
      cancelAnimationFrame.mockRestore()
    }
  })

  it("keeps polling safely while the forwarded map ref is still null", () => {
    const pendingFrames: FrameRequestCallback[] = []
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        pendingFrames.push(callback)
        return pendingFrames.length
      })
    const emptyRef = { current: null } as React.MutableRefObject<MapRef | null>

    try {
      render(<MapLibreMapComponent {...baseProps} mapRef={emptyRef} />)
      expect(() => pendingFrames[0]?.(0)).not.toThrow()
      expect(requestAnimationFrame).toHaveBeenCalledTimes(2)
    } finally {
      requestAnimationFrame.mockRestore()
    }
  })

  it("keeps polling safely before an optional map ref is supplied", () => {
    const pendingFrames: FrameRequestCallback[] = []
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        pendingFrames.push(callback)
        return pendingFrames.length
      })

    try {
      render(<MapLibreMapComponent {...baseProps} />)
      pendingFrames[0]?.(0)
      expect(requestAnimationFrame).toHaveBeenCalledTimes(2)
    } finally {
      requestAnimationFrame.mockRestore()
    }
  })

  it("does not start the intro when the map loads after unmount", () => {
    const frames = captureReadinessFrames()
    const map = makeMap()
    map.loaded.mockReturnValue(false)
    try {
      const { unmount } = render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)
      frames.runFrame()
      unmount()
      map.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(map.flyTo).not.toHaveBeenCalled()
    } finally {
      frames.restore()
    }
  })

  it("applies the sky once a late-loading map becomes ready", () => {
    let frame: FrameRequestCallback | undefined
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frame = cb
      return 7
    })
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    const map = makeMap()
    map.loaded.mockReturnValue(false)
    try {
      render(
        <MapLibreMapComponent
          {...baseProps}
          mapRef={makeRef(map)}
          isDark={false}
          urlInitialViewport={{ latitude: 55.7, longitude: 37.8, zoom: 16, pitch: 0, bearing: 0 }}
        />
      )
      expect(map.setSky).not.toHaveBeenCalled()

      map.loaded.mockReturnValue(true)
      act(() => frame?.(0))

      expect(map.setSky).toHaveBeenCalledOnce()
    } finally {
      requestFrame.mockRestore()
      cancelFrame.mockRestore()
    }
  })

  it("reapplies the night sky preset on style.load after switching to dark mode and removes the listener on unmount", () => {
    const styleLoadHandlers = new Set<() => void>()
    const on = vi.fn((event: string, handler: () => void) => {
      if (event === "style.load") styleLoadHandlers.add(handler)
    })
    const off = vi.fn((event: string, handler: () => void) => {
      if (event === "style.load") styleLoadHandlers.delete(handler)
    })
    const map = { ...makeMap(), on, off }
    const ref = makeRef(map)

    const { rerender, unmount } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} isDark={false} />
    )
    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} isDark />)

    map.setSky.mockClear()
    expect(styleLoadHandlers.size).toBeGreaterThan(0)

    act(() => {
      for (const handler of [...styleLoadHandlers]) handler()
    })

    expect(map.setSky).toHaveBeenCalledWith({
      "sky-color": "#100f0e",
      "sky-horizon-blend": 0.3,
      "horizon-color": "#1a1917",
      "horizon-fog-blend": 0.8,
      "fog-color": "#1a1917",
      "fog-ground-blend": 0.5,
    })

    const activeHandlers = [...styleLoadHandlers]
    unmount()

    for (const handler of activeHandlers) {
      expect(off).toHaveBeenCalledWith("style.load", handler)
    }
    expect(styleLoadHandlers.size).toBe(0)
  })

  it("reapplies the night sky preset on style.load while the map reports unloaded", () => {
    const styleLoadHandlers = new Set<() => void>()
    const on = vi.fn((event: string, handler: () => void) => {
      if (event === "style.load") styleLoadHandlers.add(handler)
    })
    const off = vi.fn((event: string, handler: () => void) => {
      if (event === "style.load") styleLoadHandlers.delete(handler)
    })
    const map = { ...makeMap(), on, off }
    map.loaded.mockReturnValue(false)
    const ref = makeRef(map)

    const { rerender, unmount } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} isDark={false} />
    )
    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} isDark />)

    expect(map.setSky).not.toHaveBeenCalled()
    expect(styleLoadHandlers.size).toBeGreaterThan(0)

    act(() => {
      for (const handler of [...styleLoadHandlers]) handler()
    })

    expect(map.setSky).toHaveBeenCalledWith({
      "sky-color": "#100f0e",
      "sky-horizon-blend": 0.3,
      "horizon-color": "#1a1917",
      "horizon-fog-blend": 0.8,
      "fog-color": "#1a1917",
      "fog-ground-blend": 0.5,
    })

    unmount()
  })

  it("unmounts cleanly when a map exposes on without off for style.load", () => {
    const on = vi.fn()
    const map = { ...makeMap(), on }
    const { unmount } = render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} isDark />)

    expect(on).toHaveBeenCalledWith("style.load", expect.any(Function))
    expect(() => unmount()).not.toThrow()
  })

  it("subscribes to map.once('load') when unloaded and runs readiness when load fires", () => {
    const frames = captureReadinessFrames()
    let loadHandler: (() => void) | undefined
    const once = vi.fn((event: string, handler: () => void) => {
      if (event === "load") loadHandler = handler
    })
    const off = vi.fn()
    const map = { ...makeMap(), once, off }
    map.loaded.mockReturnValue(false)

    try {
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)
      frames.runFrame()

      expect(once).toHaveBeenCalledExactlyOnceWith("load", expect.any(Function))
      expect(map.resize).not.toHaveBeenCalled()
      expect(map.flyTo).not.toHaveBeenCalled()

      act(() => loadHandler?.())

      expect(map.resize).toHaveBeenCalledOnce()
      expect(map.setSky).toHaveBeenCalledOnce()
      expect(map.flyTo).toHaveBeenCalledExactlyOnceWith(CAMPUS_INTRO_FLIGHT)
    } finally {
      frames.restore()
    }
  })

  it("unregisters map.off('load') on unmount before load and ignores late load callbacks", () => {
    const frames = captureReadinessFrames()
    let registeredWithOff: (() => void) | undefined
    const onceWithOff = vi.fn((event: string, handler: () => void) => {
      if (event === "load") registeredWithOff = handler
    })
    const off = vi.fn()
    const mapWithOff = { ...makeMap(), once: onceWithOff, off }
    mapWithOff.loaded.mockReturnValue(false)

    let registeredWithoutOff: (() => void) | undefined
    const onceWithoutOff = vi.fn((event: string, handler: () => void) => {
      if (event === "load") registeredWithoutOff = handler
    })
    const mapWithoutOff = { ...makeMap(), once: onceWithoutOff }
    mapWithoutOff.loaded.mockReturnValue(false)

    try {
      const first = render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(mapWithOff)} />)
      frames.runFrame()
      expect(registeredWithOff).toBeDefined()

      first.unmount()
      expect(off).toHaveBeenCalledExactlyOnceWith("load", registeredWithOff)

      const second = render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(mapWithoutOff)} />)
      frames.runFrame()
      expect(registeredWithoutOff).toBeDefined()

      second.unmount()
      act(() => registeredWithoutOff?.())
      expect(mapWithoutOff.resize).not.toHaveBeenCalled()
      expect(mapWithoutOff.setSky).not.toHaveBeenCalled()
      expect(mapWithoutOff.flyTo).not.toHaveBeenCalled()

      // When map.loaded() turns true on a subsequent poll after map.once("load")
      // was registered, onReady runs once and unregisters the stale load handler.
      const lateOff = vi.fn()
      let lateLoadHandler: (() => void) | undefined
      const lateOnce = vi.fn((event: string, handler: () => void) => {
        if (event === "load") lateLoadHandler = handler
      })
      const lateMap = { ...makeMap(), once: lateOnce, off: lateOff }
      lateMap.loaded.mockReturnValue(false)
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(lateMap)} />)
      frames.runFrame()
      expect(lateLoadHandler).toBeDefined()
      lateMap.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(lateOff).toHaveBeenCalledExactlyOnceWith("load", lateLoadHandler)
      expect(lateMap.resize).toHaveBeenCalledOnce()
      // Firing the stale load callback afterwards is a no-op (applied guard).
      act(() => lateLoadHandler?.())
      expect(lateMap.resize).toHaveBeenCalledOnce()
    } finally {
      frames.restore()
    }
  })

  it("stops readiness polling after reaching MAX_READY_POLLS when the map never loads", () => {
    let pendingFrame: FrameRequestCallback | undefined
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pendingFrame = cb
      return 1
    })
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined)
    const map = makeMap()
    map.loaded.mockReturnValue(false)

    try {
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)

      for (let i = 0; i < 605; i += 1) {
        const nextFrame = pendingFrame
        pendingFrame = undefined
        if (!nextFrame) break
        act(() => nextFrame(0))
      }

      // Initial mount frame + 600 retries, then stops on poll #600.
      expect(requestFrame).toHaveBeenCalledTimes(601)
      expect(pendingFrame).toBeUndefined()
      expect(map.resize).not.toHaveBeenCalled()
    } finally {
      requestFrame.mockRestore()
      cancelFrame.mockRestore()
    }
  })
})

describe("MapLibreMap requested place", () => {
  const poi = CAMPUS_POIS[1]!
  const other = CAMPUS_POIS[2]!
  const ask = (entry: typeof poi) => ({ kind: "poi" as const, id: entry.id, coords: entry.coords })
  const easeSpy = (ref: ReturnType<typeof makeRef>) =>
    (ref.current as unknown as { easeTo: ReturnType<typeof vi.fn> }).easeTo

  it("opens the popup of the requested place and pans to it", async () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)
    expect(latestPoi(poi.id)!.isPopupOpen).toBe(false)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} requestedPlace={ask(poi)} />)

    await waitFor(() => expect(latestPoi(poi.id)!.isPopupOpen).toBe(true))
    expect(latestPoi(other.id)!.isPopupOpen).toBe(false)
    expect(easeSpy(ref)).toHaveBeenCalledExactlyOnceWith({
      center: [poi.coords[1], poi.coords[0]],
      duration: 600,
    })
  })

  it("lets the popup be closed, and opens it again on a new request", () => {
    const ref = makeRef(makeMap())
    const request = ask(poi)
    const view = () => <MapLibreMapComponent {...baseProps} mapRef={ref} requestedPlace={request} />
    const { rerender } = render(view())
    expect(latestPoi(poi.id)!.isPopupOpen).toBe(true)

    act(() => (latestPoi(poi.id)!.onPopupClose as () => void)())
    rerender(view())
    expect(latestPoi(poi.id)!.isPopupOpen).toBe(false)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} requestedPlace={ask(poi)} />)
    expect(latestPoi(poi.id)!.isPopupOpen).toBe(true)
  })

  it("jumps to the requested place for a reader who asked for less motion", () => {
    preferReducedMotion()
    const ref = makeRef(makeMap())
    const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={ref} />)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} requestedPlace={ask(poi)} />)

    expect(easeSpy(ref)).toHaveBeenCalledExactlyOnceWith({
      center: [poi.coords[1], poi.coords[0]],
      duration: 0,
    })
  })

  it("pans with the map it currently holds", () => {
    const [first, second] = [makeRef(makeMap()), makeRef(makeMap())]
    const { rerender } = render(<MapLibreMapComponent {...baseProps} mapRef={first} />)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={second} requestedPlace={ask(poi)} />)

    expect(easeSpy(second)).toHaveBeenCalledOnce()
    expect(easeSpy(first)).not.toHaveBeenCalled()
  })

  it("pans back to the building already selected when it is asked for again", () => {
    const [building] = getCampusBuildings("en")
    const ref = makeRef(makeMap())
    const view = (requestedPlace: MapPlace | null) => (
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        selectedBuilding={building!.letter}
        requestedPlace={requestedPlace}
      />
    )
    const { rerender } = render(view(null))
    easeSpy(ref).mockClear()

    rerender(
      view({
        kind: "building",
        building: building!.letter,
        floor: 1,
        room: null,
        coords: building!.geoCoords,
      })
    )

    expect(easeSpy(ref)).toHaveBeenCalledExactlyOnceWith({
      center: [building!.geoCoords[1], building!.geoCoords[0]],
      duration: 600,
    })
  })

  it("keeps an open popup when the request is withdrawn", () => {
    const { rerender } = render(<MapLibreMapComponent {...baseProps} requestedPlace={ask(poi)} />)

    rerender(<MapLibreMapComponent {...baseProps} requestedPlace={null} />)

    expect(latestPoi(poi.id)!.isPopupOpen).toBe(true)
  })
})

describe("MapLibreMapComponent popup lifecycle", () => {
  it("closes an open building popup when selectedBuilding is cleared", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding={null} />)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
  })

  it("closes an open building popup when selectedBuilding switches to another building", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ПА" />)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
  })

  it("closes open POI and event popups when selectedBuilding changes", () => {
    const ref = makeRef(makeMap())
    const mapEvents = [
      {
        id: "event-1",
        title: "Open Lecture",
        startsAt: "2026-05-15T10:00:00Z",
        endsAt: "2026-05-15T12:00:00Z",
        buildingId: "ГУК" as const,
        location: "ГУК-305",
        geoCoords: [55.71405, 37.81165] as [number, number],
      },
    ]
    const { rerender } = render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        selectedBuilding={null}
        mapEvents={mapEvents}
      />
    )

    fireEvent.click(screen.getAllByTestId("poi-open")[0]!)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    rerender(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        selectedBuilding="ГУК"
        mapEvents={mapEvents}
      />
    )
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)

    fireEvent.click(screen.getByTestId("event-open"))
    expect(latestEvent("event-1")?.isPopupOpen).toBe(true)

    rerender(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        selectedBuilding="ПА"
        mapEvents={mapEvents}
      />
    )
    expect(latestEvent("event-1")?.isPopupOpen).toBe(false)
  })

  it("still opens a newly requested POI popup when selectedBuilding changes in the same render", () => {
    const ref = makeRef(makeMap())
    const poi = CAMPUS_POIS[1]!
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    rerender(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        selectedBuilding={null}
        requestedPlace={{ kind: "poi", id: poi.id, coords: poi.coords }}
      />
    )
    expect(latestPoi(poi.id)?.isPopupOpen).toBe(true)
  })

  it("closes an open building popup when its category is hidden and shown again", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} activeCategory="all" />
    )

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} activeCategory="sports" />)
    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} activeCategory="all" />)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
  })

  it("does not focus a detached building trigger after category filtering hides it", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} activeCategory="all" />
    )

    const originalTrigger = screen.getByTestId("building-open-ГУК")
    originalTrigger.focus()
    fireEvent.click(originalTrigger)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("building-popup-close-ГУК")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const detachedFocusSpy = vi.spyOn(originalTrigger, "focus")
    try {
      const escapeEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
        bubbles: true,
      })
      act(() => {
        popupCloseButton.dispatchEvent(escapeEvent)
      })
      expect(escapeEvent.defaultPrevented).toBe(false)
      expect(popupCloseButton).toHaveFocus()

      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} activeCategory="sports" />)
      expect(originalTrigger.isConnected).toBe(false)
      expect(detachedFocusSpy).not.toHaveBeenCalled()

      rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} activeCategory="all" />)
      expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
      expect(screen.getByTestId("building-open-ГУК")).not.toHaveFocus()
    } finally {
      detachedFocusSpy.mockRestore()
    }
  })

  it("defers building popup Escape focus return until the parent clears selectedBuilding", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    const trigger = screen.getByTestId("building-open-ГУК")
    trigger.focus()
    fireEvent.click(trigger)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    const popupCloseButton = screen.getByTestId("building-popup-close-ГУК")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
    })
    act(() => {
      popupCloseButton.dispatchEvent(escapeEvent)
    })

    expect(escapeEvent.defaultPrevented).toBe(false)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)
    expect(popupCloseButton).toHaveFocus()

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding={null} />)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
    expect(trigger).toHaveFocus()
  })

  it("clears pending building Escape focus when switching to another popup", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    const buildingTrigger = screen.getByTestId("building-open-ГУК")
    buildingTrigger.focus()
    fireEvent.click(buildingTrigger)
    const popupCloseButton = screen.getByTestId("building-popup-close-ГУК")
    popupCloseButton.focus()

    act(() => {
      popupCloseButton.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true })
      )
    })

    const poiTrigger = screen.getAllByTestId("poi-open")[0]!
    poiTrigger.focus()
    fireEvent.click(poiTrigger)
    expect(screen.getByTestId("poi-popup-close")).toBeInTheDocument()

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding={null} />)
    expect(buildingTrigger).not.toHaveFocus()
  })

  it("clears pending building Escape focus when requestedPlace changes", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    const buildingTrigger = screen.getByTestId("building-open-ГУК")
    buildingTrigger.focus()
    fireEvent.click(buildingTrigger)
    const popupCloseButton = screen.getByTestId("building-popup-close-ГУК")
    popupCloseButton.focus()

    act(() => {
      popupCloseButton.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true })
      )
    })

    const targetPoi = CAMPUS_POIS[0]!
    rerender(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={ref}
        selectedBuilding="ГУК"
        requestedPlace={{ kind: "poi", id: targetPoi.id, coords: targetPoi.coords }}
      />
    )
    fireEvent.click(screen.getByTestId("poi-popup-close"))

    expect(buildingTrigger).not.toHaveFocus()
  })

  it("does not focus a detached POI trigger on Escape inside its popup", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} />)

    const poiTrigger = screen.getAllByTestId("poi-open")[0]!
    poiTrigger.focus()
    fireEvent.click(poiTrigger)
    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const detachedFocusSpy = vi.spyOn(poiTrigger, "focus")
    try {
      poiTrigger.remove()
      expect(poiTrigger.isConnected).toBe(false)

      const escapeEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
        bubbles: true,
      })
      act(() => {
        popupCloseButton.dispatchEvent(escapeEvent)
      })

      expect(escapeEvent.defaultPrevented).toBe(true)
      expect(detachedFocusSpy).not.toHaveBeenCalled()
      expect(screen.queryByTestId("poi-popup-close")).not.toBeInTheDocument()
    } finally {
      detachedFocusSpy.mockRestore()
    }
  })

  it("does not yank focus back to the building trigger if focus moved outside the popup before close", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    const buildingTrigger = screen.getByTestId("building-open-ГУК")
    buildingTrigger.focus()
    fireEvent.click(buildingTrigger)
    const popupCloseButton = screen.getByTestId("building-popup-close-ГУК")
    popupCloseButton.focus()

    act(() => {
      popupCloseButton.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true })
      )
    })

    const mapControl = screen.getByTestId("map-click")
    mapControl.focus()
    expect(mapControl).toHaveFocus()

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding={null} />)
    expect(mapControl).toHaveFocus()
    expect(buildingTrigger).not.toHaveFocus()
  })

  it("does not restore focus to the previous building trigger when another building is selected", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />
    )

    const buildingTrigger = screen.getByTestId("building-open-ГУК")
    buildingTrigger.focus()
    fireEvent.click(buildingTrigger)
    const popupCloseButton = screen.getByTestId("building-popup-close-ГУК")
    popupCloseButton.focus()

    act(() => {
      popupCloseButton.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true })
      )
    })

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="А" />)
    expect(buildingTrigger).not.toHaveFocus()
  })

  it("keeps an open building popup when selectedBuilding matches it", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding={null} />
    )

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} selectedBuilding="ГУК" />)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)
  })

  it("does not open a building popup while suppressBuildingPopup is true", () => {
    render(
      <MapLibreMapComponent {...baseProps} mapRef={makeRef(makeMap())} suppressBuildingPopup />
    )

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
  })

  it("closes an open building popup when suppressBuildingPopup becomes true", () => {
    const ref = makeRef(makeMap())
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={ref} suppressBuildingPopup={false} />
    )

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(true)

    rerender(<MapLibreMapComponent {...baseProps} mapRef={ref} suppressBuildingPopup />)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
  })

  it("still opens POI and event popups while suppressBuildingPopup is true", () => {
    render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={makeRef(makeMap())}
        suppressBuildingPopup
        mapEvents={[{ id: "event-1", buildingId: "ГУК", geoCoords: [55.71405, 37.81165] } as never]}
      />
    )

    fireEvent.click(screen.getAllByTestId("poi-open")[0]!)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    fireEvent.click(screen.getByTestId("event-open"))
    expect(latestEvent("event-1")?.isPopupOpen).toBe(true)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
  })

  it("closes POI and event popups when opening a building with suppressBuildingPopup", () => {
    render(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={makeRef(makeMap())}
        suppressBuildingPopup
        mapEvents={[{ id: "event-1", buildingId: "ГУК", geoCoords: [55.71405, 37.81165] } as never]}
      />
    )

    fireEvent.click(screen.getAllByTestId("poi-open")[0]!)
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)

    fireEvent.click(screen.getByTestId("event-open"))
    expect(latestEvent("event-1")?.isPopupOpen).toBe(true)

    fireEvent.click(screen.getByTestId("building-open-ГУК"))
    expect(latestEvent("event-1")?.isPopupOpen).toBe(false)
    expect(latestBuilding("ГУК")?.isPopupOpen).toBe(false)
  })

  it("keeps a newly opened POI or event popup open when deselecting the current building", () => {
    const ref = makeRef(makeMap())
    const mapEvents = [
      {
        id: "event-1",
        title: "Open Lecture",
        startsAt: "2026-05-15T10:00:00Z",
        endsAt: "2026-05-15T12:00:00Z",
        buildingId: "ГУК" as const,
        location: "ГУК-305",
        geoCoords: [55.71405, 37.81165] as [number, number],
      },
    ]

    function StatefulMap() {
      const [selectedBuilding, setSelectedBuilding] = useState<BuildingId | null>("ГУК")
      return (
        <>
          <output data-testid="selected-building">{selectedBuilding ?? ""}</output>
          <button type="button" onClick={() => setSelectedBuilding("ГУК")}>
            Select GUK
          </button>
          <MapLibreMapComponent
            {...baseProps}
            mapRef={ref}
            selectedBuilding={selectedBuilding}
            onSelectBuilding={setSelectedBuilding}
            onDeselectBuilding={() => setSelectedBuilding(null)}
            mapEvents={mapEvents}
          />
        </>
      )
    }

    render(<StatefulMap />)

    fireEvent.click(screen.getAllByTestId("poi-open")[0]!)
    expect(screen.getByTestId("selected-building").textContent).toBe("")
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(true)

    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    expect(screen.getByTestId("selected-building").textContent).toBe("ГУК")
    expect(latestPoi("metro-vykhino")?.isPopupOpen).toBe(false)

    fireEvent.click(screen.getByTestId("event-open"))
    expect(screen.getByTestId("selected-building").textContent).toBe("")
    expect(latestEvent("event-1")?.isPopupOpen).toBe(true)
  })

  it("passes mapReady to MapControls once the map becomes ready", () => {
    const frames = captureReadinessFrames()
    try {
      const map = makeMap()
      map.loaded.mockReturnValue(false)
      render(<MapLibreMapComponent {...baseProps} mapRef={makeRef(map)} />)
      expect(renderedOverlayProps.controls.at(-1)?.mapReady).toBe(false)

      map.loaded.mockReturnValue(true)
      frames.runFrame()
      expect(renderedOverlayProps.controls.at(-1)?.mapReady).toBe(true)
    } finally {
      frames.restore()
    }
  })
})
