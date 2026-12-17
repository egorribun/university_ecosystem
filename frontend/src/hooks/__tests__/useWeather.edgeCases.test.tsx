import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { weatherQueryKey } from "@/api/hooks/weather"
import type { WeatherCoordinates, WeatherSnapshot } from "@/api/weather"
import { CAMPUS_COORDINATES } from "@/constants/campus"
import { useWeather } from "../useWeather"

const makeQueryClient = () => new QueryClient()

const makeWrapper = (queryClient: QueryClient) => {
  const Wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return Wrapper
}

const makeWeatherResponse = (snapshot: WeatherSnapshot) =>
  new Response(
    JSON.stringify({
      current: {
        weather_code: snapshot.conditionCode,
        temperature_2m: snapshot.temperatureC,
        time: snapshot.observedAt,
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  )

const sessionCacheKeyFor = (coordinates: WeatherCoordinates): string => {
  const [, , latitude, longitude] = weatherQueryKey(coordinates)
  return `weather:snapshot:${latitude},${longitude}`
}

describe("useWeather edge cases", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = makeQueryClient()
    window.sessionStorage.clear()
  })

  afterEach(async () => {
    cleanup()
    await queryClient.cancelQueries()
    queryClient.clear()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    window.sessionStorage.clear()
  })

  it("returns the full deterministic Lighthouse snapshot metadata in LHCI mode", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchMock)

    const { result } = renderHook(() => useWeather(), { wrapper: makeWrapper(queryClient) })

    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(result.current.data).toMatchObject({
      conditionCode: 2,
      conditionLabel: "Partly cloudy",
      temperatureC: 20,
      observedAt: "2026-01-01T12:00:00.000Z",
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("refetches for updated coordinates when overrideCoordinates change", async () => {
    const firstCoords: WeatherCoordinates = { lat: 10, lon: 20 }
    const secondCoords: WeatherCoordinates = { lat: 30, lon: 40 }

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeWeatherResponse({
          conditionCode: 0,
          conditionLabel: "Clear sky",
          temperatureC: 11,
          observedAt: "2026-06-01T10:00:00.000Z",
        })
      )
      .mockResolvedValueOnce(
        makeWeatherResponse({
          conditionCode: 3,
          conditionLabel: "Overcast",
          temperatureC: 26,
          observedAt: "2026-06-01T11:00:00.000Z",
        })
      )
    vi.stubGlobal("fetch", fetchMock)

    const { result, rerender } = renderHook(
      ({ coordinates }: { coordinates: WeatherCoordinates }) => useWeather({ coordinates }),
      {
        initialProps: { coordinates: firstCoords },
        wrapper: makeWrapper(queryClient),
      }
    )

    await waitFor(() => expect(result.current.data?.temperatureC).toBe(11))
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("latitude=10")

    rerender({ coordinates: secondCoords })

    await waitFor(() => expect(result.current.data?.temperatureC).toBe(26))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("latitude=30")
  })

  it("queries prefers-reduced-motion media feature to suppress weather animation", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      makeWeatherResponse({
        conditionCode: 0,
        conditionLabel: "Clear sky",
        temperatureC: 24,
        observedAt: "2026-06-01T12:00:00.000Z",
      })
    )
    vi.stubGlobal("fetch", fetchMock)

    const { result } = renderHook(() => useWeather(), { wrapper: makeWrapper(queryClient) })

    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(result.current.data?.animation).toBe("none")
  })

  it("resets forceRefresh after a refresh so subsequent fetches honor fresh session cache", async () => {
    const firstCoords: WeatherCoordinates = { lat: 12, lon: 34 }
    const secondCoords: WeatherCoordinates = { lat: 56, lon: 78 }
    const cachedSecond: WeatherSnapshot = {
      conditionCode: 1,
      conditionLabel: "Mainly clear",
      temperatureC: 19,
      observedAt: "2026-06-01T14:00:00.000Z",
    }

    window.sessionStorage.setItem(
      sessionCacheKeyFor(secondCoords),
      JSON.stringify({
        data: cachedSecond,
        expiresAt: Date.now() + 60_000,
      })
    )

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeWeatherResponse({
          conditionCode: 0,
          conditionLabel: "Clear sky",
          temperatureC: 15,
          observedAt: "2026-06-01T12:00:00.000Z",
        })
      )
      .mockResolvedValueOnce(
        makeWeatherResponse({
          conditionCode: 2,
          conditionLabel: "Partly cloudy",
          temperatureC: 17,
          observedAt: "2026-06-01T13:00:00.000Z",
        })
      )
    vi.stubGlobal("fetch", fetchMock)

    const { result, rerender } = renderHook(
      ({ coordinates }: { coordinates: WeatherCoordinates }) => useWeather({ coordinates }),
      {
        initialProps: { coordinates: firstCoords },
        wrapper: makeWrapper(queryClient),
      }
    )

    await waitFor(() => expect(result.current.data?.temperatureC).toBe(15))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      await result.current.refresh()
    })
    await waitFor(() => expect(result.current.data?.temperatureC).toBe(17))
    expect(fetchMock).toHaveBeenCalledTimes(2)

    rerender({ coordinates: secondCoords })

    await waitFor(() => expect(result.current.data?.temperatureC).toBe(19))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("exposes expired session cache as placeholder data immediately after hydration while network fetch is pending", async () => {
    const staleSnapshot: WeatherSnapshot = {
      conditionCode: 3,
      conditionLabel: "Overcast",
      temperatureC: 9,
      observedAt: "2026-06-01T08:00:00.000Z",
    }
    window.sessionStorage.setItem(
      sessionCacheKeyFor(CAMPUS_COORDINATES),
      JSON.stringify({
        data: staleSnapshot,
        expiresAt: Date.now() - 10_000,
      })
    )

    const fetchMock = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true }
          )
        })
    )
    vi.stubGlobal("fetch", fetchMock)

    const { result, unmount } = renderHook(() => useWeather(), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.data?.temperatureC).toBe(9)
    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    unmount()
  })
})
