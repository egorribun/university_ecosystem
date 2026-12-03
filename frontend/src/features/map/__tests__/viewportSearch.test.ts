import { describe, expect, it } from "vitest"

import { serializeMapViewport, type MapSearch } from "../schema"
import { isSameMapViewportSearch } from "../viewportSearch"

describe("isSameMapViewportSearch", () => {
  const current: MapSearch = { z: 17, lat: 55.7144, lng: 37.81478, p: 0, b: 0 }

  it("matches a URL that already holds the serialized viewport", () => {
    const next = serializeMapViewport({
      zoom: 17.02,
      latitude: 55.714401,
      longitude: 37.814779,
      pitch: 0.4,
      bearing: 0.3,
    })
    expect(isSameMapViewportSearch(current, next)).toBe(true)
  })

  it.each([
    ["z", { z: 17.1 }],
    ["lat", { lat: 55.71441 }],
    ["lng", { lng: 37.81479 }],
    ["p", { p: 10 }],
    ["b", { b: 15 }],
  ] as const)("detects a changed %s", (_field, change) => {
    expect(isSameMapViewportSearch(current, { ...current, ...change })).toBe(false)
  })

  it("does not treat a URL without a viewport as the current viewport", () => {
    expect(isSameMapViewportSearch({}, current)).toBe(false)
  })
})
