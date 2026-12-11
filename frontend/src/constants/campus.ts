export type CampusCoordinates = { readonly lat: number; readonly lon: number }

export const CAMPUS_COORDINATES: CampusCoordinates = Object.freeze({
  lat: 55.7144,
  lon: 37.81478,
})

/** Detail level where 44px campus markers remain individually operable. */
export const CAMPUS_DETAIL_ZOOM = 17

/**
 * The furthest the map zooms out, in place of clustering markers: half a level
 * out from the detail zoom. There only markers whose coordinates lie within
 * about 20 m of each other still touch, and a desktop map shows most of the
 * campus; a level out, markers 40 m apart overlap, and by zoom 15 a dozen pairs.
 */
export const CAMPUS_MIN_ZOOM = CAMPUS_DETAIL_ZOOM - 0.5

/**
 * The campus area in degrees. The map URL accepts no viewport centre outside
 * it, and the map cannot be panned out of it.
 */
export const CAMPUS_AREA_BOUNDS = Object.freeze({
  south: 55.6,
  north: 55.8,
  west: 37.7,
  east: 37.9,
})

/** Minimum pointer and keyboard target size required by the map UI contract. */
export const MAP_INTERACTIVE_TARGET_PX = 44
