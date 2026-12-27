import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"
import { CAMPUS_STRUCTURE_ACADEMIC } from "@/data/campusBuildingsStructureAcademic"
import { CAMPUS_STRUCTURE_ADMINISTRATIVE } from "@/data/campusBuildingsStructureAdministrative"
import { createResidentialStructure } from "@/data/campusBuildingsStructureResidential"
import {
  BUILDING_IDS,
  MAP_CATEGORIES,
  extractFloorFromRoomId,
  findRoom,
  getBuildingById,
  getCampusBuildings,
} from "@/data/campusBuildings"

const toStructuralShape = (building: {
  letter: string
  tags: readonly string[]
  geoCoords: readonly [number, number]
  floors: ReadonlyArray<{
    floor: number
    rooms: ReadonlyArray<{
      id: string
      number: string
      type: string
      capacity?: number
    }>
  }>
}) => ({
  letter: building.letter,
  tags: [...building.tags],
  geoCoords: [...building.geoCoords],
  floors: building.floors.map((floor) => ({
    floor: floor.floor,
    rooms: floor.rooms.map(({ id, number, type, capacity }) => ({
      id,
      number,
      type,
      ...(capacity === undefined ? {} : { capacity }),
    })),
  })),
})

describe("campus building data helpers", () => {
  it("keeps the canonical residential campus dataset byte-for-byte stable", () => {
    const digest = createHash("sha256")
      .update(JSON.stringify(createResidentialStructure()))
      .digest("hex")

    // Keep the deterministic test vector readable while avoiding a false
    // high-entropy secret finding on one long hexadecimal literal.
    const expectedDigest = [
      "0aa818e0",
      "41c539ea",
      "e2020bfa",
      "21fe30fc",
      "2a861abd",
      "8bb56c69",
      "049ef25d",
      "cd2d2da9",
    ].join("")

    expect(digest).toBe(expectedDigest)
  })

  it.each([
    [
      "academic",
      CAMPUS_STRUCTURE_ACADEMIC,
      [
        "de4eebab",
        "a563b857",
        "f4163ff5",
        "ff57409b",
        "0eda5334",
        "0e5af123",
        "7470636f",
        "b27e8e05",
      ].join(""),
    ],
    [
      "administrative",
      CAMPUS_STRUCTURE_ADMINISTRATIVE,
      [
        "522b155b",
        "bf2639f1",
        "813fd8de",
        "d6c82ba0",
        "c8822b93",
        "2b4aabc8",
        "26087057",
        "db8610f3",
      ].join(""),
    ],
  ])(
    "keeps the canonical %s campus dataset byte-for-byte stable",
    (_name, dataset, expectedDigest) => {
      const digest = createHash("sha256").update(JSON.stringify(dataset)).digest("hex")
      expect(digest).toBe(expectedDigest)
    }
  )

  it("keeps the localized result identical to the decomposed structural data", () => {
    const structuralData = [
      ...CAMPUS_STRUCTURE_ACADEMIC,
      ...CAMPUS_STRUCTURE_ADMINISTRATIVE,
      ...createResidentialStructure(),
    ]

    expect(structuralData.map((building) => building.letter)).toEqual(BUILDING_IDS)
    expect(getCampusBuildings("en").map(toStructuralShape)).toEqual(
      structuralData.map(toStructuralShape)
    )
    expect(getCampusBuildings("ru").map((building) => building.structureId)).toEqual(
      structuralData.map((building) => building.structureId)
    )
    expect(getCampusBuildings("en").map((building) => building.structureId)).toEqual(
      structuralData.map((building) => building.structureId.replace(/^(?:стр|к)\.\s+/u, "bldg. "))
    )
  })

  it("builds localized structures and reuses the locale cache", () => {
    const buildings = getCampusBuildings("en")
    expect(buildings).toHaveLength(BUILDING_IDS.length)
    expect(buildings.map((building) => building.letter)).toEqual(BUILDING_IDS)
    expect(getCampusBuildings("en")).toBe(buildings)
    expect(getCampusBuildings("en-US")).toHaveLength(BUILDING_IDS.length)
    expect(getCampusBuildings("unknown-locale")).toHaveLength(BUILDING_IDS.length)
    expect(getCampusBuildings()).toHaveLength(BUILDING_IDS.length)
    expect(buildings.every((building) => building.floors.length === building.floorCount)).toBe(true)
    expect(
      buildings.some((building) => building.floors.some((floor) => floor.rooms.length > 0))
    ).toBe(true)
  })

  it("finds buildings and rooms, including missing values", () => {
    const building = getBuildingById("ГУК", "en")
    expect(building?.letter).toBe("ГУК")
    expect(getBuildingById("ЦИТ", "ru-RU")?.letter).toBe("ЦИТ")

    const found = findRoom("ГУК-305", "en")
    expect(found?.room.id).toBe("ГУК-305")
    expect(found?.floor.floor).toBe(3)
    expect(found?.building.letter).toBe("ГУК")
    expect(findRoom("missing-room", "en")).toBeUndefined()
  })

  it("extracts floor numbers and exposes map categories", () => {
    expect(extractFloorFromRoomId("ГУК-305")).toBe(3)
    expect(extractFloorFromRoomId("ПА-102")).toBe(1)
    expect(extractFloorFromRoomId("missing")).toBeNull()
    expect(extractFloorFromRoomId("ГУК-X05")).toBeNull()
    expect(extractFloorFromRoomId("ГУК-")).toBeNull()
    expect(MAP_CATEGORIES).toEqual(["study", "food", "sports", "services", "housing", "events"])
  })
})
