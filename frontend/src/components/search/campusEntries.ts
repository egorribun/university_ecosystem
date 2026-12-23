/**
 * The campus map as search entries. The dialog imports this module on demand:
 * the building data must not travel with the dialog itself.
 */
import { getCampusBuildings } from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"
import type { SearchEntry } from "./searchItems"

const placeUrl = (id: string) => `/map?place=${encodeURIComponent(id)}`

export function getCampusEntries(
  locale: string,
  t: (key: string, options: { ns: "map" }) => string
): SearchEntry[] {
  const buildings = getCampusBuildings(locale)
  const map = { ns: "map" } as const
  return [
    ...buildings.map((building): SearchEntry => ({
      key: `building:${building.letter}`,
      kind: "building",
      title: building.name,
      summary: building.address,
      url: placeUrl(building.letter),
      alias: building.letter,
      keywords: building.address,
    })),
    ...CAMPUS_POIS.map((poi): SearchEntry => ({
      key: `place:${poi.id}`,
      kind: "place",
      title: t(`poi.items.${poi.i18nKey}.name`, map),
      summary: t(`poi.categories.${poi.type}`, map),
      url: placeUrl(poi.id),
      keywords: t(`poi.categories.${poi.type}`, map),
    })),
    ...buildings.flatMap((building) =>
      building.floors.flatMap((floor) =>
        floor.rooms.map((room): SearchEntry => ({
          key: `room:${room.id}`,
          kind: "room",
          title: room.name ? `${room.id} · ${room.name}` : room.id,
          summary: building.name,
          url: placeUrl(room.id),
          keywords: `${building.letter} ${room.number} ${building.name}`,
        }))
      )
    ),
  ]
}
