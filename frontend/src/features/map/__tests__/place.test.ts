import { describe, expect, it } from "vitest"
import * as v from "valibot"
import { CAMPUS_DETAIL_ZOOM } from "@/constants/campus"
import { getCampusBuildings } from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"
import { scheduleSearchSchema } from "@/features/schedule/schema"
import { findMapPlace, placeViewport } from "@/features/map/place"
import { mapSearchSchema } from "@/features/map/schema"

/** Read inside a test: the campus data is built on the first request. */
function campus() {
  const buildings = getCampusBuildings("en")
  return { buildings, main: buildings[0]!, second: buildings[1]! }
}

describe("findMapPlace", () => {
  it("opens a building on its first floor", () => {
    const { buildings, second } = campus()
    expect(findMapPlace(buildings, second.letter)).toEqual({
      kind: "building",
      building: second.letter,
      floor: 1,
      room: null,
      coords: second.geoCoords,
    })
  })

  it("opens a room on its own floor", () => {
    const { buildings, main } = campus()
    const floor = main.floors.at(-1)!
    const room = floor.rooms.at(-1)!
    expect(floor.floor).toBeGreaterThan(1)

    expect(findMapPlace(buildings, room.id)).toEqual({
      kind: "building",
      building: main.letter,
      floor: floor.floor,
      room: room.id,
      coords: main.geoCoords,
    })
  })

  it("finds a place outside the buildings", () => {
    const { buildings } = campus()
    const poi = CAMPUS_POIS.at(-1)!

    expect(findMapPlace(buildings, poi.id)).toEqual({ kind: "poi", id: poi.id, coords: poi.coords })
  })

  it("knows nothing about other ids", () => {
    const { buildings, main } = campus()
    expect(findMapPlace(buildings, "nowhere")).toBeNull()
    expect(findMapPlace([], main.letter)).toBeNull()
  })

  it("starts the camera on the place at campus scale", () => {
    const { buildings, main } = campus()
    expect(placeViewport(findMapPlace(buildings, main.letter)!)).toEqual({
      latitude: main.geoCoords[0],
      longitude: main.geoCoords[1],
      zoom: CAMPUS_DETAIL_ZOOM,
      pitch: 45,
      bearing: 0,
    })
  })
})

describe("deep link search parameters", () => {
  it("keeps a place of the map and drops anything that is not a string", () => {
    expect(v.parse(mapSearchSchema, { place: "ГУК-101" }).place).toBe("ГУК-101")
    expect(v.parse(mapSearchSchema, { place: 7 }).place).toBeUndefined()
  })

  it("keeps a lesson of the schedule and drops anything that is not a string", () => {
    expect(v.parse(scheduleSearchSchema, { lesson: "lesson-1" }).lesson).toBe("lesson-1")
    expect(v.parse(scheduleSearchSchema, { lesson: ["a"] }).lesson).toBeUndefined()
  })
})
