import { describe, it, expect } from "vitest"

import { BUILDING_COLORS } from "@/data/campusBuildings"
import { parseBuildingRoom } from "../buildingIcons"

describe("parseBuildingRoom", () => {
  it("parses a multi-char building id and room number", () => {
    const parsed = parseBuildingRoom("ГУК-305")
    expect(parsed).not.toBeNull()
    expect(parsed!.building).toBe("ГУК")
    expect(parsed!.room).toBe("305")
    expect(typeof parsed!.colorVar).toBe("string")
    expect(parsed!.colorHex.startsWith("#")).toBe(true)
  })

  it("returns null for null/empty input", () => {
    expect(parseBuildingRoom(null)).toBeNull()
    expect(parseBuildingRoom(undefined)).toBeNull()
    expect(parseBuildingRoom("")).toBeNull()
  })

  it("returns null when there is no separating dash", () => {
    expect(parseBuildingRoom("Спорт. зал")).toBeNull()
  })

  it("returns null when the dash is at the start (empty building)", () => {
    expect(parseBuildingRoom("-101")).toBeNull()
  })

  it("returns null when the room does not start with a digit", () => {
    expect(parseBuildingRoom("А-абв")).toBeNull()
  })

  it("parses a single-letter building id", () => {
    expect(parseBuildingRoom("А-101")).toEqual({ building: "А", room: "101", ...BUILDING_COLORS.А })
  })

  it("ignores surrounding whitespace", () => {
    expect(parseBuildingRoom("  ПА-201 ")).toEqual({
      building: "ПА",
      room: "201",
      ...BUILDING_COLORS.ПА,
    })
  })

  it("returns null when the room only contains a digit after a letter", () => {
    expect(parseBuildingRoom("ГУК-А305")).toBeNull()
  })

  it("uses the default color for an unknown building id", () => {
    const parsed = parseBuildingRoom("ZZ-1")
    expect(parsed).not.toBeNull()
    expect(parsed!.building).toBe("ZZ")
    expect(parsed!.colorHex).toBe("#a8a29e") // DEFAULT_COLOR
    expect(parsed!.colorVar).toBe("var(--color-stone-400)")
    expect(parsed!.badgeVar).toBe("var(--color-stone-600)")
  })
})
