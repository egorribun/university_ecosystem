/**
 * `?place=` of the map route: a building letter, a room id or a POI id, as the
 * search dialog links them.
 */
import { CAMPUS_DETAIL_ZOOM } from "@/constants/campus"
import type { BuildingId, CampusBuilding } from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"
import type { MapViewport } from "./schema"

export type MapPlace =
  | {
      kind: "building"
      building: BuildingId
      floor: number
      room: string | null
      coords: [number, number]
    }
  | { kind: "poi"; id: string; coords: [number, number] }

export function findMapPlace(buildings: readonly CampusBuilding[], id: string): MapPlace | null {
  for (const building of buildings) {
    const at = { kind: "building", building: building.letter, coords: building.geoCoords } as const
    if (building.letter === id) return { ...at, floor: 1, room: null }
    for (const floor of building.floors) {
      if (floor.rooms.some((room) => room.id === id)) {
        return { ...at, floor: floor.floor, room: id }
      }
    }
  }
  const poi = CAMPUS_POIS.find((entry) => entry.id === id)
  return poi ? { kind: "poi", id: poi.id, coords: poi.coords } : null
}

/** The camera a map opened on a place starts with. */
export function placeViewport({ coords: [latitude, longitude] }: MapPlace): MapViewport {
  return { latitude, longitude, zoom: CAMPUS_DETAIL_ZOOM, pitch: 45, bearing: 0 }
}
