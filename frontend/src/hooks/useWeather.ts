import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"

import { weatherQueryOptions } from "@/api/hooks/weather"
import { CAMPUS_COORDINATES } from "@/constants/campus"
import { WEATHER_CACHE_TTL_MS, WeatherFetchError, fetchWeatherSnapshot } from "@/api/weather"
import type { WeatherCoordinates, WeatherSnapshot } from "@/api/weather"
import { getWeatherIconMeta } from "@/utils/weatherIcons"
import type { WeatherAnimationVariant } from "@/utils/weatherIcons"
import useMediaQuery from "./useMediaQuery"

const WEATHER_TRANSLATION_BASE = "dashboard:weather.conditions"

const getWeatherFallback = (error: Error | null): WeatherSnapshot | null =>
  error instanceof WeatherFetchError ? error.fallback : null

// Lighthouse audits run without the transactional backend and must not make
// an external Open-Meteo request in the critical navigation window. Keep a
// deterministic, representative snapshot in the audit-only bundle; Vite
// replaces the flag at build time and removes this branch from production.
const LHCI_WEATHER_SNAPSHOT: WeatherSnapshot = {
  conditionCode: 2,
  conditionLabel: "Partly cloudy",
  temperatureC: 20,
  observedAt: "2026-01-01T12:00:00.000Z",
}

export interface UseWeatherOptions {
  coordinates?: WeatherCoordinates
  cacheTtlMs?: number
}

interface WeatherData extends WeatherSnapshot {
  icon: string
  translationKey: string
  translationKeySuffix: string
  animation: WeatherAnimationVariant
}

export interface UseWeatherResult {
  data: WeatherData | null
  isLoading: boolean
}

/**
 * Standard TanStack Query weather hook (matches project convention per
 * useDashboardSchedule, useNewsListQuery, useEventsListQuery).
 *
 * Cache layer: TanStack Query in-memory + sessionStorage cold-mount
 * placeholderData (handled by weatherQueryOptions factory). The
 * underlying `fetchWeatherSnapshot` helper continues to write to
 * sessionStorage on success so a fresh tab on subsequent visits gets
 * an instant paint via placeholderData read.
 *
 * `WeatherFetchError` thrown by queryFn surfaces via `query.error`
 * preserving the fallback snapshot semantics.
 */
export const useWeather = (options: UseWeatherOptions = {}): UseWeatherResult => {
  const { coordinates: overrideCoordinates, cacheTtlMs = WEATHER_CACHE_TTL_MS } = options
  const [hasHydrated, setHasHydrated] = useState(false)
  const coordinates = useMemo<WeatherCoordinates>(
    () =>
      overrideCoordinates
        ? Object.freeze({ lat: overrideCoordinates.lat, lon: overrideCoordinates.lon })
        : CAMPUS_COORDINATES,
    [overrideCoordinates]
  )
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  const query = useQuery({
    ...weatherQueryOptions(coordinates, cacheTtlMs, {
      allowSessionCachePlaceholder: hasHydrated,
    }),
    queryFn: async ({ signal }: { signal?: AbortSignal }): Promise<WeatherSnapshot> => {
      if (import.meta.env.VITE_LHCI === "true") return LHCI_WEATHER_SNAPSHOT
      return fetchWeatherSnapshot({ coordinates, cacheTtlMs, signal })
    },
  })

  useEffect(() => {
    setHasHydrated(true)
  }, [])

  const data = useMemo<WeatherData | null>(() => {
    const snapshot = query.data ?? getWeatherFallback(query.error)
    if (!snapshot) return null
    const meta = getWeatherIconMeta(snapshot.conditionCode)
    const animation: WeatherAnimationVariant = prefersReducedMotion ? "none" : meta.animation
    return {
      ...snapshot,
      icon: meta.icon,
      translationKeySuffix: meta.translationKeySuffix,
      translationKey: `${WEATHER_TRANSLATION_BASE}.${meta.translationKeySuffix}`,
      animation,
    }
  }, [query.data, query.error, prefersReducedMotion])

  return {
    data,
    isLoading: query.isPending,
  }
}
