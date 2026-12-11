import { describe, expect, it } from "vitest"
import { getCampusBuildings } from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"
import {
  layoutCollocatedMarkerOffsets,
  MAP_MARKER_SAFE_GAP_PX,
  MAP_POPUP_GAP_PX,
  MAP_MARKER_SLOTS_PER_ROW,
  popupDistanceAbove,
  popupOffsetAbove,
  type MapMarkerLayoutItem,
  type MapMarkerOffset,
} from "@/features/map/markerCollocationLayout"

const SHARED = { latitude: 55.7144, longitude: 37.81478 }

function pin(id: string, at = SHARED): MapMarkerLayoutItem {
  return { id, ...at, width: 44, height: 50, anchor: "bottom" }
}

function dot(id: string, at = SHARED): MapMarkerLayoutItem {
  return { id, ...at, width: 44, height: 44, anchor: "center" }
}

/** The target rectangle of a marker relative to its coordinate's screen point. */
function targetRect(item: MapMarkerLayoutItem, [x, y]: MapMarkerOffset) {
  const top = item.anchor === "bottom" ? y - item.height : y - item.height / 2
  return { left: x - item.width / 2, right: x + item.width / 2, top, bottom: top + item.height }
}

function expectSeparatedTargets(
  items: readonly MapMarkerLayoutItem[],
  offsets: ReadonlyMap<string, MapMarkerOffset>
) {
  for (let left = 0; left < items.length; left += 1) {
    for (let right = left + 1; right < items.length; right += 1) {
      const a = targetRect(items[left]!, offsets.get(items[left]!.id)!)
      const b = targetRect(items[right]!, offsets.get(items[right]!.id)!)
      const horizontalGap = Math.max(b.left - a.right, a.left - b.right)
      const verticalGap = Math.max(b.top - a.bottom, a.top - b.bottom)
      expect(Math.max(horizontalGap, verticalGap)).toBeGreaterThanOrEqual(MAP_MARKER_SAFE_GAP_PX)
    }
  }
}

describe("layoutCollocatedMarkerOffsets", () => {
  it("keeps every marker that is alone on its coordinate exactly on it", () => {
    const offsets = layoutCollocatedMarkerOffsets([
      pin("a", { latitude: 55.7, longitude: 37.8 }),
      // A neighbour a hair away is a different coordinate, not a shared one.
      dot("b", { latitude: 55.7, longitude: 37.800001 }),
      pin("c", { latitude: 55.700001, longitude: 37.8 }),
    ])

    expect([...offsets]).toEqual([
      ["a", [0, 0]],
      ["b", [0, 0]],
      ["c", [0, 0]],
    ])
  })

  it("keeps the first marker on a shared coordinate and alternates the rest right and left", () => {
    const items = ["building", "e1", "e2", "e3", "e4"].map((id) => pin(id))
    const offsets = layoutCollocatedMarkerOffsets(items)
    const column = 44 + MAP_MARKER_SAFE_GAP_PX

    expect([...offsets]).toEqual([
      ["building", [0, 0]],
      ["e1", [column, 0]],
      ["e2", [-column, 0]],
      ["e3", [2 * column, 0]],
      ["e4", [-2 * column, 0]],
    ])
    expectSeparatedTargets(items, offsets)
  })

  it("starts a further row below once a row is full", () => {
    const items = Array.from({ length: MAP_MARKER_SLOTS_PER_ROW * 2 + 1 }, (_, index) =>
      pin(`m${index}`)
    )
    const offsets = layoutCollocatedMarkerOffsets(items)
    const column = 44 + MAP_MARKER_SAFE_GAP_PX
    const row = 50 + MAP_MARKER_SAFE_GAP_PX

    expect(offsets.get("m5")).toEqual([0, row])
    expect(offsets.get("m6")).toEqual([column, row])
    expect(offsets.get("m9")).toEqual([-2 * column, row])
    expect(offsets.get("m10")).toEqual([0, 2 * row])
    expect(Object.is(offsets.get("m5")![0], -0)).toBe(false)
    expectSeparatedTargets(items, offsets)
  })

  it("sizes rows for both anchors when centred and bottom-anchored markers share a point", () => {
    const items = [
      dot("poi"),
      ...Array.from({ length: MAP_MARKER_SLOTS_PER_ROW }, (_, index) => pin(`pin${index}`)),
    ]
    const offsets = layoutCollocatedMarkerOffsets(items)

    // A centred dot reaches 22px below the point, a pin 50px above it.
    expect(offsets.get("pin4")).toEqual([0, 22 + 50 + MAP_MARKER_SAFE_GAP_PX])
    expectSeparatedTargets(items, offsets)
  })

  it("uses the widest marker of a group for its column spacing", () => {
    const wide = { ...pin("wide"), width: 60 }
    const offsets = layoutCollocatedMarkerOffsets([wide, pin("next")])

    expect(offsets.get("next")).toEqual([60 + MAP_MARKER_SAFE_GAP_PX, 0])
  })

  it("never moves earlier markers when later markers are appended", () => {
    const initial = [pin("building"), dot("poi", { latitude: 55.71, longitude: 37.81 }), pin("e1")]
    const before = layoutCollocatedMarkerOffsets(initial)
    const after = layoutCollocatedMarkerOffsets([...initial, pin("e2"), pin("e3")])

    for (const item of initial) expect(after.get(item.id)).toEqual(before.get(item.id))
  })

  it("places the campus data on its coordinates and fans out only shared ones", () => {
    const buildings = getCampusBuildings("en")
    const items = [
      ...buildings.map((building) =>
        pin(`building-${building.letter}`, {
          latitude: building.geoCoords[0],
          longitude: building.geoCoords[1],
        })
      ),
      ...CAMPUS_POIS.map((poi) =>
        dot(`poi-${poi.id}`, { latitude: poi.coords[0], longitude: poi.coords[1] })
      ),
      ...buildings.slice(0, 2).map((building) =>
        pin(`event-${building.letter}`, {
          latitude: building.geoCoords[0],
          longitude: building.geoCoords[1],
        })
      ),
    ]
    const offsets = layoutCollocatedMarkerOffsets(items)
    const shared = new Set([
      "poi-fix-price",
      ...buildings.slice(0, 2).map((b) => `event-${b.letter}`),
    ])

    for (const item of items) {
      if (shared.has(item.id)) expect(offsets.get(item.id)).not.toEqual([0, 0])
      else expect(offsets.get(item.id)).toEqual([0, 0])
    }
    expectSeparatedTargets(
      items.filter((item) => item.id === "poi-gorzdrav" || item.id === "poi-fix-price"),
      offsets
    )
  })
})

describe("popupDistanceAbove", () => {
  it("clears the marker at its largest scale by the popup gap, rounded up to a pixel", () => {
    expect(MAP_POPUP_GAP_PX).toBe(2)
    expect(popupDistanceAbove(60, 1.15)).toBe(69 + MAP_POPUP_GAP_PX)
    expect(popupDistanceAbove(45, 1.15)).toBe(52 + MAP_POPUP_GAP_PX)
    expect(popupDistanceAbove(22, 1.2)).toBe(27 + MAP_POPUP_GAP_PX)
  })

  it("does not round float noise up by a whole pixel", () => {
    // 50 × 1.1 is 55.000…01 in floating point.
    expect(popupDistanceAbove(50, 1.1)).toBe(55 + MAP_POPUP_GAP_PX)
    expect(popupDistanceAbove(50, 1)).toBe(50 + MAP_POPUP_GAP_PX)
  })
})

describe("popupOffsetAbove", () => {
  it("opens a popup the given distance above an offset marker", () => {
    expect(popupOffsetAbove([68, 74], 52)).toEqual([68, 22])
  })

  it("opens a popup above the coordinate of a marker without an offset", () => {
    expect(popupOffsetAbove(undefined, 18)).toEqual([0, -18])
  })
})
