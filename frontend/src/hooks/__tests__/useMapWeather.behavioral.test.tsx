// Behavioral tests for map weather caching, wall-hour parsing, LHCI mode, and refetch policy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

import { useMapWeather, type MapWeatherData } from "../useMapWeather"

const LEGACY_CACHE_KEY = "map.weather.cache"
const CACHE_KEY = "map.weather.cache.v2"
const CACHE_VERSION = 2
const CACHE_TTL = 30 * 60 * 1000
const FIXED_NOW = new Date("2026-10-20T12:00:00.000Z").getTime()

const EXPECTED_API_URL =
  "https://api.open-meteo.com/v1/forecast" +
  "?latitude=55.7144" +
  "&longitude=37.81478" +
  "&current=temperature_2m,weather_code,is_day,apparent_temperature,wind_speed_10m,relative_humidity_2m,uv_index" +
  "&hourly=temperature_2m,weather_code" +
  "&forecast_hours=12" +
  "&wind_speed_unit=ms" +
  "&timezone=Europe/Moscow"

const BASE_CURRENT = {
  temperature_2m: 12.4,
  weather_code: 1,
  is_day: 1,
  apparent_temperature: 11,
  wind_speed_10m: 4.2,
  relative_humidity_2m: 71,
  uv_index: 3,
}

const BASE_API_RESPONSE = {
  current: BASE_CURRENT,
  hourly: {
    time: ["2026-05-15T13:00", "2026-05-15T14:00"],
    temperature_2m: [12, 13],
    weather_code: [1, 2],
  },
}

const CACHED_WEATHER: MapWeatherData = {
  temperature: 25,
  weatherCode: 0,
  isDay: false,
  condition: "clear",
  feelsLike: 24,
  windSpeed: 3.1,
  humidity: 45,
  uvIndex: 1,
  hourlyForecast: [{ hour: 10, temperature: 25, condition: "clear" }],
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function serializeCache(
  data: MapWeatherData,
  overrides: { version?: number; windSpeedUnit?: string; timestamp?: number } = {}
): string {
  return JSON.stringify({
    version: overrides.version ?? CACHE_VERSION,
    windSpeedUnit: overrides.windSpeedUnit ?? "ms",
    timestamp: overrides.timestamp ?? FIXED_NOW,
    data,
  })
}

function createWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

describe("useMapWeather — behavioral contracts", () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(() => {
    localStorage.clear()
    fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse(BASE_API_RESPONSE))
    vi.stubGlobal("fetch", fetchMock)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    localStorage.clear()
  })

  it("requests the exact Open-Meteo endpoint and caches under the campus-weather query key", async () => {
    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(EXPECTED_API_URL)
      expect(client.getQueryData(["campus-weather"])).toEqual(result.current.data)
    } finally {
      unmount()
      client.clear()
    }
  })

  it("rejects a cached entry with an outdated schema version and evicts it before fetch resolves", async () => {
    vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)
    localStorage.setItem(CACHE_KEY, serializeCache(CACHED_WEATHER, { version: 1 }))

    let resolveFetch!: (response: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
    )

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      expect(result.current.data).toBeUndefined()
      expect(localStorage.getItem(CACHE_KEY)).toBeNull()

      resolveFetch(jsonResponse(BASE_API_RESPONSE))
      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(result.current.data?.temperature).toBe(12)
    } finally {
      unmount()
      client.clear()
    }
  })

  it("accepts a cache entry stamped at exact current time and keeps it in localStorage", () => {
    vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)
    const stored = serializeCache(CACHED_WEATHER, { timestamp: FIXED_NOW })
    localStorage.setItem(CACHE_KEY, stored)

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      expect(result.current.isSuccess).toBe(true)
      expect(result.current.data).toEqual(CACHED_WEATHER)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(localStorage.getItem(CACHE_KEY)).toBe(stored)
    } finally {
      unmount()
      client.clear()
    }
  })

  it("expires a cache entry at exact TTL age and evicts it on mount", async () => {
    vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)
    localStorage.setItem(
      CACHE_KEY,
      serializeCache(CACHED_WEATHER, { timestamp: FIXED_NOW - CACHE_TTL })
    )

    let resolveFetch!: (response: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
    )

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      expect(result.current.data).toBeUndefined()
      expect(localStorage.getItem(CACHE_KEY)).toBeNull()

      resolveFetch(jsonResponse(BASE_API_RESPONSE))
      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(result.current.data?.temperature).toBe(12)
    } finally {
      unmount()
      client.clear()
    }
  })

  it("handles omitted hourly payload and omitted hourly temperature_2m collection", async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ current: BASE_CURRENT }))

    const missingHourlyClient = new QueryClient()
    const missingHourly = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(missingHourlyClient),
    })
    try {
      await waitFor(() => expect(missingHourly.result.current.isSuccess).toBe(true))
      expect(missingHourly.result.current.data?.hourlyForecast).toEqual([])
      expect(missingHourly.result.current.data?.temperature).toBe(12)
    } finally {
      missingHourly.unmount()
      missingHourlyClient.clear()
    }

    localStorage.clear()
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({
        current: BASE_CURRENT,
        hourly: {
          time: ["2026-05-15T14:00"],
          weather_code: [0],
        },
      })
    )

    const missingTempClient = new QueryClient()
    const missingTemp = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(missingTempClient),
    })
    try {
      await waitFor(() => expect(missingTemp.result.current.isSuccess).toBe(true))
      expect(missingTemp.result.current.data?.hourlyForecast).toEqual([
        { hour: 14, temperature: 0, condition: "clear" },
      ])
    } finally {
      missingTemp.unmount()
      missingTempClient.clear()
    }
  })

  it("caps hourly forecast output at 12 points when more hours are returned", async () => {
    const times = Array.from(
      { length: 14 },
      (_, idx) => `2026-05-15T${String(idx).padStart(2, "0")}:00`
    )
    const temps = Array.from({ length: 14 }, (_, idx) => idx + 5)
    const codes = Array.from({ length: 14 }, () => 0)

    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({
        current: BASE_CURRENT,
        hourly: { time: times, temperature_2m: temps, weather_code: codes },
      })
    )

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data?.hourlyForecast).toHaveLength(12)
      expect(result.current.data?.hourlyForecast.map((point) => point.hour)).toEqual([
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
      ])
    } finally {
      unmount()
      client.clear()
    }
  })

  it("rejects overlong timestamp fields and extra segments while accepting multi-digit fractional seconds", async () => {
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({
        current: BASE_CURRENT,
        hourly: {
          time: [
            "2026-05-15-01T12:00",
            "02026-05-15T12:00",
            "2026-005-15T12:00",
            "2026-05-015T12:00",
            "2026-05-15T012:00",
            "2026-05-15T12:030",
            "2026-05-15T12:00:015",
            "2026-05-15T12:00:12.a5",
            "2026-05-15T12:00:12.5a",
            "2026-05-15T13:45:12.500",
          ],
          temperature_2m: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          weather_code: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
      })
    )

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data?.hourlyForecast).toEqual([
        { hour: 13, temperature: 10, condition: "clear" },
      ])
    } finally {
      unmount()
      client.clear()
    }
  })

  it("enforces exact calendar and time boundaries on provider wall timestamps", async () => {
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({
        current: BASE_CURRENT,
        hourly: {
          time: [
            "2026-02-29T11:00",
            "2026-05-00T10:00",
            "2026-05-15T12:60",
            "2026-05-15T12:00:60",
            "2026-01-15T08:00",
            "2026-12-15T09:00",
            "2026-05-01T10:00",
            "2026-05-15T11:59",
            "2026-05-15T12:00:59",
          ],
          temperature_2m: [1, 2, 3, 4, 5, 6, 7, 8, 9],
          weather_code: [0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
      })
    )

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data?.hourlyForecast.map((point) => point.hour)).toEqual([
        8, 9, 10, 11, 12,
      ])
    } finally {
      unmount()
      client.clear()
    }
  })

  it("drops provider timestamps with a month outside 01-12 or without a minute field", async () => {
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({
        current: BASE_CURRENT,
        hourly: {
          time: ["2026-00-15T07:00", "2026-13-15T08:00", "2026-05-15T09", "2026-05-15T10:00"],
          temperature_2m: [1, 2, 3, 4],
          weather_code: [0, 0, 0, 0],
        },
      })
    )

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data?.hourlyForecast).toEqual([
        { hour: 10, temperature: 4, condition: "clear" },
      ])
    } finally {
      unmount()
      client.clear()
    }
  })

  it.each([
    ["a string", "2026-05-15T07:00"],
    ["an object", { "0": "2026-05-15T07:00" }],
    ["a number", 7],
  ])(
    "returns an empty hourly forecast when the provider sends its time list as %s",
    async (_kind, time) => {
      fetchMock.mockImplementationOnce(async () =>
        jsonResponse({
          current: BASE_CURRENT,
          hourly: { time, temperature_2m: [5], weather_code: [0] },
        })
      )

      const client = new QueryClient()
      const { result, unmount } = renderHook(() => useMapWeather(), {
        wrapper: createWrapper(client),
      })

      try {
        await waitFor(() => expect(result.current.isSuccess).toBe(true))
        expect(result.current.data?.hourlyForecast).toEqual([])
        expect(result.current.data?.temperature).toBe(Math.round(BASE_CURRENT.temperature_2m))
      } finally {
        unmount()
        client.clear()
      }
    }
  )

  it("ignores and preserves localStorage entries in LHCI mode while returning full deterministic data", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)

    const storedCache = serializeCache(CACHED_WEATHER, { timestamp: FIXED_NOW })
    localStorage.setItem(CACHE_KEY, storedCache)
    localStorage.setItem(LEGACY_CACHE_KEY, "legacy-payload")

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual({
        temperature: 20,
        weatherCode: 2,
        isDay: true,
        condition: "cloudy",
        feelsLike: 19,
        windSpeed: 2.5,
        humidity: 50,
        uvIndex: 2,
        hourlyForecast: [
          { hour: 12, temperature: 20, condition: "cloudy" },
          { hour: 13, temperature: 21, condition: "clear" },
        ],
      })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(localStorage.getItem(LEGACY_CACHE_KEY)).toBe("legacy-payload")
      expect(localStorage.getItem(CACHE_KEY)).toBe(storedCache)
    } finally {
      unmount()
      client.clear()
    }
  })

  it("uses cache and evicts legacy storage when VITE_LHCI is an empty string", () => {
    vi.stubEnv("VITE_LHCI", "")
    vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)

    localStorage.setItem(CACHE_KEY, serializeCache(CACHED_WEATHER, { timestamp: FIXED_NOW }))
    localStorage.setItem(LEGACY_CACHE_KEY, "legacy-payload")

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      expect(result.current.isSuccess).toBe(true)
      expect(result.current.data).toEqual(CACHED_WEATHER)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(localStorage.getItem(LEGACY_CACHE_KEY)).toBeNull()
    } finally {
      unmount()
      client.clear()
    }
  })

  it("retains inactive query data in memory until 2 * CACHE_TTL elapses", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(FIXED_NOW)

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(result.current.isSuccess).toBe(true)
      expect(fetchMock).toHaveBeenCalledOnce()

      unmount()
      localStorage.clear()

      act(() => {
        vi.advanceTimersByTime(2 * CACHE_TTL - 1)
      })
      expect(client.getQueryData(["campus-weather"])).toEqual(result.current.data)

      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(client.getQueryData(["campus-weather"])).toBeUndefined()
    } finally {
      client.clear()
      vi.useRealTimers()
    }
  })

  it("does not refetch on window focus after cached weather data becomes stale", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(FIXED_NOW)

    const client = new QueryClient()
    const { result, unmount } = renderHook(() => useMapWeather(), {
      wrapper: createWrapper(client),
    })

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(result.current.isSuccess).toBe(true)
      expect(result.current.isStale).toBe(false)
      expect(fetchMock).toHaveBeenCalledOnce()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CACHE_TTL + 1_000)
      })
      expect(result.current.isStale).toBe(true)

      await act(async () => {
        window.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      unmount()
      client.clear()
      vi.useRealTimers()
    }
  })
})
