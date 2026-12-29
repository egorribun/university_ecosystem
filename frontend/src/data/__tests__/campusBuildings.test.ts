import { describe, expect, it } from "vitest"

import {
  BUILDING_COLORS,
  BUILDING_IDS,
  MAP_CATEGORIES,
  extractFloorFromRoomId,
  getCampusBuildings,
} from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"
import enMapData from "@/i18n/locales/en/map.json"
import ruMapData from "@/i18n/locales/ru/map.json"

const buildingById = (letter: string, locale?: string) =>
  getCampusBuildings(locale).find((building) => building.letter === letter)

const roomById = (id: string, locale?: string) =>
  getCampusBuildings(locale)
    .flatMap((building) => building.floors)
    .flatMap((floor) => floor.rooms)
    .find((room) => room.id === id)

describe("campusBuildings palette and localization", () => {
  it("provides distinct color tokens and localized addresses for every building", () => {
    const colorVars = new Set<string>()
    const colorHexes = new Set<string>()
    const badgeVars = new Set<string>()

    for (const id of BUILDING_IDS) {
      const palette = BUILDING_COLORS[id]
      expect(palette.colorVar).toBeTruthy()
      expect(palette.colorHex).toBeTruthy()
      expect(palette.badgeVar).toBeTruthy()
      colorVars.add(palette.colorVar)
      colorHexes.add(palette.colorHex)
      badgeVars.add(palette.badgeVar)
    }

    expect(colorVars.size).toBe(BUILDING_IDS.length)
    expect(colorHexes.size).toBe(BUILDING_IDS.length)
    expect(badgeVars.size).toBe(BUILDING_IDS.length)

    for (const building of getCampusBuildings("en")) {
      const palette = BUILDING_COLORS[building.letter]
      expect(building.colorVar).toBe(palette.colorVar)
      expect(building.colorHex).toBe(palette.colorHex)
      expect(building.address).toBe(enMapData.buildings[building.letter].address)
      expect(building.address.length).toBeGreaterThan(0)
    }
  })

  it("resolves regional locale subtags to their base language metadata", () => {
    const ruDirect = buildingById("ГУК", "ru")
    const ruRegional = buildingById("ГУК", "ru-RU")
    const ruMixedCase = buildingById("ГУК", "RU-ru")
    const enRegional = buildingById("ГУК", "en-US")

    expect(ruDirect?.name).toBe(ruMapData.buildings["ГУК"].name)
    expect(ruDirect?.address).toBe(ruMapData.buildings["ГУК"].address)
    expect(ruRegional?.name).toBe(ruMapData.buildings["ГУК"].name)
    expect(ruMixedCase?.name).toBe(ruMapData.buildings["ГУК"].name)
    expect(enRegional?.name).toBe(enMapData.buildings["ГУК"].name)
    expect(enRegional?.address).toBe(enMapData.buildings["ГУК"].address)
    expect(ruRegional?.name).not.toBe(enRegional?.name)

    expect(roomById("ГУК-101", "ru-RU")?.name).toBe(ruMapData.rooms["ГУК-101"].name)
    expect(roomById("ГУК-101", "en-US")?.name).toBe(enMapData.rooms["ГУК-101"].name)
  })

  it("falls back to English metadata for omitted, empty, or unsupported locales", () => {
    const defaultBuildings = getCampusBuildings()
    const emptyLocaleBuildings = getCampusBuildings("")
    const unsupportedBuildings = getCampusBuildings("fr-FR")

    expect(getCampusBuildings()).toBe(defaultBuildings)
    expect(defaultBuildings[0]?.name).toBe(enMapData.buildings["ГУК"].name)
    expect(emptyLocaleBuildings[0]?.name).toBe(enMapData.buildings["ГУК"].name)
    expect(unsupportedBuildings[0]?.name).toBe(enMapData.buildings["ГУК"].name)
  })

  it("localizes structureId for all buildings across direct, regional, and fallback locales", () => {
    const expectedEn: Record<(typeof BUILDING_IDS)[number], string> = {
      ГУК: "bldg. 8",
      ПА: "bldg. 5",
      ЛК: "bldg. 4",
      А: "bldg. 1",
      Б: "bldg. 3",
      СК: "bldg. 7",
      О2: "bldg. 2",
      О6: "bldg. 6",
      ЦИТ: "bldg. 16",
    }
    const expectedRu: Record<(typeof BUILDING_IDS)[number], string> = {
      ГУК: "стр. 8",
      ПА: "стр. 5",
      ЛК: "стр. 4",
      А: "стр. 1",
      Б: "к. 3",
      СК: "стр. 7",
      О2: "стр. 2",
      О6: "к. 6",
      ЦИТ: "стр. 16",
    }

    const enStructureIds = Object.fromEntries(
      getCampusBuildings("en").map((building) => [building.letter, building.structureId])
    )
    const ruStructureIds = Object.fromEntries(
      getCampusBuildings("ru").map((building) => [building.letter, building.structureId])
    )

    expect(enStructureIds).toEqual(expectedEn)
    expect(ruStructureIds).toEqual(expectedRu)
    expect(buildingById("ГУК", "en-US")?.structureId).toBe("bldg. 8")
    expect(buildingById("ГУК", "ru-RU")?.structureId).toBe("стр. 8")
    expect(buildingById("ГУК")?.structureId).toBe("bldg. 8")
    expect(buildingById("ГУК", "fr-FR")?.structureId).toBe("bldg. 8")
  })
})

describe("campusBuildings category coverage and dining tags", () => {
  it.each(["ru", "en"] as const)(
    "covers every map category with at least one building (%s)",
    (locale) => {
      const buildings = getCampusBuildings(locale)
      const poiCategories: ReadonlySet<string> = new Set(CAMPUS_POIS.map((poi) => poi.type))

      expect(poiCategories.has("food")).toBe(true)
      expect(MAP_CATEGORIES.some((category) => !poiCategories.has(category))).toBe(true)

      for (const category of MAP_CATEGORIES) {
        expect(buildings.some((building) => building.tags.includes(category))).toBe(true)
      }
    }
  )

  it.each(["ru", "en"] as const)(
    "assigns the food tag strictly to ГУК, ПА, ЛК, and О2 (%s)",
    (locale) => {
      const buildings = getCampusBuildings(locale)
      const diningLetters = buildings
        .filter((building) => building.tags.includes("food"))
        .map((building) => building.letter)

      expect(diningLetters).toEqual(["ГУК", "ПА", "ЛК", "О2"])

      for (const letter of ["А", "Б", "СК", "О6", "ЦИТ"] as const) {
        expect(buildings.find((building) => building.letter === letter)?.tags).not.toContain("food")
      }
    }
  )

  it("exposes localized dining amenities and leaves О6 unchanged without the food tag", () => {
    expect(buildingById("ПА", "ru")?.amenities).toContain("Буфет")
    expect(buildingById("ЛК", "ru")?.amenities).toContain("Буфет")
    expect(buildingById("О2", "ru")?.amenities).toContain("Столовая")
    expect(buildingById("ГУК", "ru")?.amenities).toContain("Столовая")

    expect(buildingById("ПА", "en")?.amenities).toContain("Snack bar")
    expect(buildingById("ЛК", "en")?.amenities).toContain("Snack bar")
    expect(buildingById("О2", "en")?.amenities).toContain("Cafeteria")
    expect(buildingById("ГУК", "en")?.amenities).toContain("Cafeteria")

    const dorm6Ru = buildingById("О6", "ru")
    const dorm6En = buildingById("О6", "en")
    expect(dorm6Ru?.amenities).toEqual(["Wi-Fi", "Кухня", "Прачечная", "Столовая"])
    expect(dorm6En?.amenities).toEqual(["Wi-Fi", "Kitchen", "Laundry", "Cafeteria"])
    expect(dorm6Ru?.tags).not.toContain("food")
    expect(dorm6En?.tags).not.toContain("food")
  })
})

describe("extractFloorFromRoomId", () => {
  it("returns null for numeric room identifiers without a dash separator", () => {
    expect(extractFloorFromRoomId("305")).toBeNull()
    expect(extractFloorFromRoomId("102")).toBeNull()
    expect(extractFloorFromRoomId("0")).toBeNull()
    expect(extractFloorFromRoomId("")).toBeNull()
  })

  it("extracts the floor digit even when the dash separator is at index zero", () => {
    expect(extractFloorFromRoomId("-305")).toBe(3)
    expect(extractFloorFromRoomId("-0")).toBe(0)
    expect(extractFloorFromRoomId("ГУК-401-A")).toBe(4)
  })

  it("returns null when no digit immediately follows the dash separator", () => {
    expect(extractFloorFromRoomId("-")).toBeNull()
    expect(extractFloorFromRoomId("-A05")).toBeNull()
    expect(extractFloorFromRoomId("ГУК-")).toBeNull()
  })
})
