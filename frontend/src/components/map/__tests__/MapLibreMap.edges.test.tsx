import { fireEvent, render, screen } from "@testing-library/react"
import * as maplibregl from "maplibre-gl"
import { createElement, type MutableRefObject } from "react"
import type { MapRef } from "react-map-gl/maplibre"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CAMPUS_POIS } from "@/data/campusPOI"

const poiPopupState = vi.hoisted(() => new Map<string, boolean>())

type PoiStubProps = {
  poi: { id: string }
  isPopupOpen: boolean
  onPopupOpen: () => void
  onPopupClose: () => void
}

vi.mock("react-map-gl/maplibre", async () =>
  (await import("@/tests/helpers/mapGlMock")).mapGlMock()
)

vi.mock("@/utils/deviceCapabilities", () => ({
  isLowPowerDevice: () => false,
}))

vi.mock("@/components/map/BuildingMarker", () => ({
  BuildingMarker: () => null,
}))

vi.mock("@/components/map/EventMarker", () => ({
  EventMarker: () => null,
}))

vi.mock("@/components/map/MapControls", () => ({
  MapControls: () => null,
}))

vi.mock("@/components/map/WeatherParticles", () => ({
  WeatherParticles: () => null,
}))

vi.mock("@/components/map/POIMarker", () => ({
  POIMarker: (props: PoiStubProps) => {
    poiPopupState.set(props.poi.id, props.isPopupOpen)
    return createElement(
      "div",
      null,
      createElement(
        "button",
        { type: "button", "data-testid": "poi-open", onClick: () => props.onPopupOpen() },
        "poi open"
      ),
      createElement(
        "button",
        { type: "button", "data-testid": "poi-close", onClick: () => props.onPopupClose() },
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
                  props.onPopupClose()
                },
              },
              "close"
            )
          )
        : null
    )
  },
}))

import { MapLibreMapComponent } from "@/components/map/MapLibreMap"

function createMapRef(): MutableRefObject<MapRef | null> {
  const mapInstance: maplibregl.Map = Object.assign(Object.create(maplibregl.Map.prototype), {
    loaded: vi.fn(() => true),
    resize: vi.fn(),
    setSky: vi.fn(),
    flyTo: vi.fn(),
    once: vi.fn(),
    getCenter: vi.fn(() => ({ lat: 55.7, lng: 37.8 })),
    getZoom: vi.fn(() => 16),
    getPitch: vi.fn(() => 45),
    getBearing: vi.fn(() => 0),
  })
  const refInstance: MapRef = Object.assign(Object.create(maplibregl.Map.prototype), {
    getMap: () => mapInstance,
    easeTo: vi.fn(),
  })
  return { current: refInstance }
}

const baseProps = {
  selectedBuilding: null,
  activeCategory: "all" as const,
  highlightedBuilding: null,
  onSelectBuilding: vi.fn(),
  onDeselectBuilding: vi.fn(),
}

describe("MapLibreMap popup focus edge cases", () => {
  const firstPoi = CAMPUS_POIS[0]!

  beforeEach(() => {
    poiPopupState.clear()
    baseProps.onSelectBuilding.mockClear()
    baseProps.onDeselectBuilding.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("restores focus to the POI trigger on close when activeElement is null", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={createMapRef()} />)

    const poiOpenButton = screen.getAllByTestId("poi-open")[0]!
    poiOpenButton.focus()
    fireEvent.click(poiOpenButton)
    expect(poiPopupState.get(firstPoi.id)).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    const activeElementSpy = vi.spyOn(document, "activeElement", "get").mockReturnValue(null)
    try {
      fireEvent.click(screen.getAllByTestId("poi-close")[0]!)
    } finally {
      activeElementSpy.mockRestore()
    }

    expect(poiPopupState.get(firstPoi.id)).toBe(false)
    expect(poiOpenButton).toHaveFocus()
  })

  it("restores focus to the POI trigger when closing from inside the popup", () => {
    render(<MapLibreMapComponent {...baseProps} mapRef={createMapRef()} />)

    const poiOpenButton = screen.getAllByTestId("poi-open")[0]!
    poiOpenButton.focus()
    fireEvent.click(poiOpenButton)
    expect(poiPopupState.get(firstPoi.id)).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()

    fireEvent.click(screen.getAllByTestId("poi-close")[0]!)

    expect(poiPopupState.get(firstPoi.id)).toBe(false)
    expect(poiOpenButton).toHaveFocus()
  })

  it("clears the saved trigger when requestedPlace updates for the same POI", () => {
    const mapRef = createMapRef()
    const { rerender } = render(
      <MapLibreMapComponent {...baseProps} mapRef={mapRef} requestedPlace={null} />
    )

    const firstPoiButton = screen.getAllByTestId("poi-open")[0]!
    firstPoiButton.focus()
    fireEvent.click(firstPoiButton)
    expect(poiPopupState.get(firstPoi.id)).toBe(true)

    rerender(
      <MapLibreMapComponent
        {...baseProps}
        mapRef={mapRef}
        requestedPlace={{ kind: "poi", id: firstPoi.id, coords: firstPoi.coords }}
      />
    )
    expect(poiPopupState.get(firstPoi.id)).toBe(true)

    const popupCloseButton = screen.getByTestId("poi-popup-close")
    popupCloseButton.focus()
    expect(popupCloseButton).toHaveFocus()
    fireEvent.click(popupCloseButton)

    expect(poiPopupState.get(firstPoi.id)).toBe(false)
    expect(firstPoiButton).not.toHaveFocus()
  })
})
