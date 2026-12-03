/**
 * buildingIcons.ts — Parse room strings into building + room components.
 * Colors imported from campusBuildings.ts (single source of truth).
 * Wave 66 (Idea #4); Wave 107 — BuildingId multi-char abbreviations.
 * Wave 109 — consolidated BUILDING_COLORS (DRY).
 */

import { BUILDING_COLORS } from "@/data/campusBuildings"

/** Parsed building/room result */
export interface BuildingRoom {
  building: string
  room: string
  /** CSS color token name (e.g., "--color-blue-500") */
  colorVar: string
  /** Hex fallback for inline SVG/canvas */
  colorHex: string
  /** Darker shade behind white badge text (>= 4.5:1 contrast) */
  badgeVar: string
}

// Unknown buildings get the neutral member of the building category palette
// (warm stone ramp); colorHex stays raw for SVG/canvas fills.
const DEFAULT_COLOR = {
  colorVar: "var(--color-stone-400)",
  colorHex: "#a8a29e",
  badgeVar: "var(--color-stone-600)",
}

/**
 * Parse a room string into building ID + room number + color.
 * Handles multi-char building IDs: "ГУК-305", "ПА-201", "О2-103", "А-101".
 * Returns null for unparseable strings (e.g., "Спорт. зал").
 */
export function parseBuildingRoom(room: string | null | undefined): BuildingRoom | null {
  if (!room) return null
  const trimmed = room.trim()
  const dashIdx = trimmed.indexOf("-")
  if (dashIdx < 1) return null
  const building = trimmed.slice(0, dashIdx)
  const roomNum = trimmed.slice(dashIdx + 1)
  if (!roomNum || !/^\d/.test(roomNum)) return null
  const colors =
    (BUILDING_COLORS as Record<string, typeof DEFAULT_COLOR>)[building] ?? DEFAULT_COLOR
  return { building, room: roomNum, ...colors }
}

/**
 * Extract unique building IDs from a list of lessons.
 * Used for day stats: "корпуса ГУК, ПА, ЛК"
 */
export function uniqueBuildings(lessons: { room?: string | null }[]): string[] {
  const buildings = new Set<string>()
  for (const l of lessons) {
    const parsed = parseBuildingRoom(l.room)
    if (parsed) buildings.add(parsed.building)
  }
  return [...buildings].sort()
}
