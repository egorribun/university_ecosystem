import type { MapSearch } from "@/features/map/schema"

/**
 * Whether the URL already holds exactly this serialized viewport.
 *
 * Kept out of `schema.ts`: the `/map` route imports that module for
 * `validateSearch`, so it ships in the initial bundle, while only the lazy
 * map feature needs this comparison.
 */
export function isSameMapViewportSearch(current: MapSearch, next: MapSearch): boolean {
  return (
    current.z === next.z &&
    current.lat === next.lat &&
    current.lng === next.lng &&
    current.p === next.p &&
    current.b === next.b
  )
}
