/**
 * useMapEvents.ts — Fetch active events and resolve their campus building locations.
 * Returns geo-positioned MapEvent items ready for EventMarker rendering.
 *
 */

import { useCallback, useEffect, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import { useEventsListQuery } from "@/api/hooks/events"
import { logError } from "@/app/logger"
import { useMinuteClock } from "@/hooks/useMinuteClock"
import { parseBuildingRoom } from "@/utils/buildingIcons"
import { getCampusBuildings, type BuildingId, type CampusBuilding } from "@/data/campusBuildings"

/** Geo-positioned event for map rendering */
export interface MapEvent {
  id: string
  title: string
  startsAt: string
  endsAt: string
  buildingId: BuildingId
  participantCount?: number
  location: string
  geoCoords: [number, number]
}

/** The API accepts "" and blank event locations; they count as absent. */
function nonBlank(value?: string | null): string | null {
  return value?.trim() ? value : null
}

/**
 * Fetch active events and attach campus building geo coordinates.
 * Events with unparseable or unrecognized building locations are silently skipped.
 */
export function useMapEvents(): {
  events: MapEvent[]
  hasMoreEvents: boolean
  isLoadingMoreEvents: boolean
  isError: boolean
  isFetchNextPageError: boolean
  loadMoreEvents: () => void
  refetch: () => void
} {
  const { i18n } = useTranslation()
  const nowMs = useMinuteClock()
  const {
    events: rawEvents,
    error,
    hasNextPage,
    isFetchingNextPage,
    isError,
    isFetchNextPageError,
    fetchNextPage,
    refetch,
  } = useEventsListQuery({
    language: i18n.language,
    is_active: true,
    limit: 50,
  })

  const lastLoggedErrorRef = useRef<Error | null>(null)
  useEffect(() => {
    if (!error) {
      lastLoggedErrorRef.current = null
      return
    }
    if (lastLoggedErrorRef.current === error) return
    lastLoggedErrorRef.current = error
    logError("[map:events]", error)
  }, [error])

  const events = useMemo(() => {
    const buildings = getCampusBuildings(i18n.language)
    const buildingMap = new Map<string, CampusBuilding>(buildings.map((b) => [b.letter, b]))
    const result: MapEvent[] = []

    for (const event of rawEvents) {
      const endsAtMs = Date.parse(event.ends_at)
      if (!Number.isNaN(endsAtMs) && endsAtMs <= nowMs) continue

      const parseSource =
        nonBlank(event.location_original) ?? nonBlank(event.location) ?? nonBlank(event.location_en)
      if (!parseSource) continue

      const parsed = parseBuildingRoom(parseSource)
      if (!parsed) continue

      // Only the nine campus buildings are in the map, so any other building text is skipped.
      const building = buildingMap.get(parsed.building)
      if (!building) continue

      const displayLocation = nonBlank(event.location) ?? nonBlank(event.location_en) ?? parseSource

      result.push({
        id: event.id,
        title: event.title,
        startsAt: event.starts_at,
        endsAt: event.ends_at,
        buildingId: building.letter,
        participantCount: event.participant_count ?? undefined,
        location: displayLocation,
        geoCoords: building.geoCoords,
      })
    }

    return result
  }, [rawEvents, i18n.language, nowMs])

  const loadMoreEvents = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage({ cancelRefetch: false })
  }, [fetchNextPage, hasNextPage, isFetchingNextPage])

  const refetchEvents = useCallback(() => {
    void refetch()
  }, [refetch])

  return {
    events,
    hasMoreEvents: Boolean(hasNextPage),
    isLoadingMoreEvents: isFetchingNextPage,
    isError: Boolean(isError),
    isFetchNextPageError: Boolean(isFetchNextPageError),
    loadMoreEvents,
    refetch: refetchEvents,
  }
}
