/** A MapLibre `Marker` offset in CSS pixels: x to the right, y down. */
export type MapMarkerOffset = [number, number]

export interface MapMarkerLayoutItem {
  id: string
  latitude: number
  longitude: number
  /** Interactive target width in CSS pixels. */
  width: number
  /** Interactive target height in CSS pixels. */
  height: number
  /** The marker point MapLibre places on the coordinate. */
  anchor: "center" | "bottom"
}

/** Clear space kept between the targets of markers that share one coordinate. */
export const MAP_MARKER_SAFE_GAP_PX = 24
/** One row holds the marker on the coordinate and two neighbours on each side. */
export const MAP_MARKER_SLOTS_PER_ROW = 5
const ZERO_OFFSET: MapMarkerOffset = [0, 0]

/** Top and bottom edges of a target, relative to its anchored point. */
function verticalExtent(item: MapMarkerLayoutItem): readonly [number, number] {
  return item.anchor === "bottom" ? [-item.height, 0] : [-item.height / 2, item.height / 2]
}

/**
 * Offsets that keep every marker glued to its coordinate.
 *
 * A marker MapLibre offsets by a fixed number of pixels moves with its
 * coordinate in every frame of a pan, zoom, rotation or camera animation.
 * The offsets therefore depend only on the marker data, never on the camera:
 * a marker that is alone on its coordinate sits exactly on it, and markers
 * that share one coordinate (a building and its events, two shops in one
 * mall) keep the first in input order on the coordinate and place the others
 * beside it, alternating right and left and then in further rows below, so
 * that each one stays visible and operable. Adding markers to the end of the
 * input never moves the markers before them.
 */
export function layoutCollocatedMarkerOffsets(
  markers: readonly MapMarkerLayoutItem[]
): ReadonlyMap<string, MapMarkerOffset> {
  const groups = new Map<string, MapMarkerLayoutItem[]>()
  for (const marker of markers) {
    const key = `${marker.longitude},${marker.latitude}`
    const group = groups.get(key)
    if (group) group.push(marker)
    else groups.set(key, [marker])
  }

  const offsets = new Map<string, MapMarkerOffset>()
  for (const group of groups.values()) {
    const columnStep = Math.max(...group.map((marker) => marker.width)) + MAP_MARKER_SAFE_GAP_PX
    const extents = group.map(verticalExtent)
    const rowStep =
      Math.max(...extents.map(([, bottom]) => bottom)) -
      Math.min(...extents.map(([top]) => top)) +
      MAP_MARKER_SAFE_GAP_PX
    group.forEach((marker, slot) => {
      const column = slot % MAP_MARKER_SLOTS_PER_ROW
      const row = Math.floor(slot / MAP_MARKER_SLOTS_PER_ROW)
      if (column === 0 && row === 0) {
        offsets.set(marker.id, ZERO_OFFSET)
        return
      }
      // Columns 1, 2, 3, 4 sit one step right, one left, two right, two left.
      const side = column % 2 === 1 ? 1 : -1
      const x = column === 0 ? 0 : side * Math.ceil(column / 2) * columnStep
      offsets.set(marker.id, [x, row * rowStep])
    })
  }
  return offsets
}

/** Clear space between a marker as drawn and a popup it opens. */
export const MAP_POPUP_GAP_PX = 2

/**
 * How far above a marker's anchored point its popup opens to clear the marker
 * as drawn: the marker reaches `extent` pixels above that point and grows by
 * up to `scale` about it while hovered or selected.
 */
export function popupDistanceAbove(extent: number, scale: number): number {
  // Drop float noise (50 × 1.1 is 55.000…01) before rounding up to a pixel.
  const reach = Math.round(extent * scale * 100) / 100
  return Math.ceil(reach) + MAP_POPUP_GAP_PX
}

/** A popup offset that opens `distance` pixels above an offset marker's point. */
export function popupOffsetAbove(
  markerOffset: MapMarkerOffset | undefined,
  distance: number
): MapMarkerOffset {
  const [x, y] = markerOffset ?? ZERO_OFFSET
  return [x, y - distance]
}
