import { describe, expect, it } from "vitest"
import {
  layoutCollocatedMarkerOffsets,
  MAP_MARKER_SAFE_GAP_PX,
  MAP_MARKER_SLOTS_PER_ROW,
  type MapMarkerLayoutItem,
} from "@/features/map/markerCollocationLayout"

const SHARED = { latitude: 55.7144, longitude: 37.81478 }

function centerMarker(id: string, at = SHARED, height = 44): MapMarkerLayoutItem {
  return { id, ...at, width: 44, height, anchor: "center" }
}

function bottomMarker(id: string, at = SHARED, height = 50): MapMarkerLayoutItem {
  return { id, ...at, width: 44, height, anchor: "bottom" }
}

describe("layoutCollocatedMarkerOffsets edge cases", () => {
  it("accounts for the full height of center-anchored markers when starting a second row", () => {
    const items = Array.from({ length: MAP_MARKER_SLOTS_PER_ROW + 1 }, (_, index) =>
      centerMarker(`poi-${index}`, SHARED, 44)
    )

    const offsets = layoutCollocatedMarkerOffsets(items)
    const expectedRowStep = 44 + MAP_MARKER_SAFE_GAP_PX

    // Row 0 sits at y = 0 (covering [-22, +22]); row 1 must clear the bottom of row 0
    // plus the top half of row 1 plus the safe gap: 22 - (-22) + 24 = 68px.
    expect(offsets.get("poi-0")).toEqual([0, 0])
    expect(offsets.get("poi-5")).toEqual([0, expectedRowStep])
  })

  it("keeps the top extent of a tall center-anchored marker clear of shorter pins above it", () => {
    const items: MapMarkerLayoutItem[] = [
      centerMarker("tall-center", SHARED, 120),
      ...Array.from({ length: MAP_MARKER_SLOTS_PER_ROW }, (_, index) =>
        bottomMarker(`pin-${index}`, SHARED, 50)
      ),
    ]

    const offsets = layoutCollocatedMarkerOffsets(items)

    // Center marker extends from -60 to +60; bottom pin extends from -50 to 0.
    // Combined vertical span is 60 - (-60) = 120px, plus safe gap.
    expect(offsets.get("pin-4")).toEqual([0, 120 + MAP_MARKER_SAFE_GAP_PX])
  })

  it("reuses a single referentially stable zero offset tuple for unshifted markers", () => {
    const initial: MapMarkerLayoutItem[] = [
      bottomMarker("alone", { latitude: 55.71, longitude: 37.81 }),
      bottomMarker("group-first", SHARED),
      bottomMarker("group-second", SHARED),
    ]

    const firstLayout = layoutCollocatedMarkerOffsets(initial)
    const secondLayout = layoutCollocatedMarkerOffsets([
      ...initial,
      bottomMarker("group-third", SHARED),
    ])

    const aloneOffset = firstLayout.get("alone")
    const groupFirstOffset = firstLayout.get("group-first")

    expect(aloneOffset).toEqual([0, 0])
    expect(aloneOffset).toBe(groupFirstOffset)
    expect(secondLayout.get("alone")).toBe(aloneOffset)
    expect(secondLayout.get("group-first")).toBe(aloneOffset)
  })
})
