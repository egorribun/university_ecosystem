import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { I18nextProvider } from "react-i18next"

import { createI18nInstance } from "@/i18n/config"
import { useMapEvents } from "./useMapEvents"
import * as campusData from "@/data/campusBuildings"

/**
 * useMapEvents — fetches active events and resolves campus building
 * geo-coordinates for each. Events without a parseable / recognised
 * building are silently skipped.
 *
 * We mock useEventsListQuery so the hook receives controlled fixtures
 * and assert the mapping shape: building parsing → lookup of the campus
 * building by its letter → its geoCoords.
 */

function newClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  })
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function wrapperWithLanguage(client: QueryClient, language: "en" | "ru") {
  const i18n = createI18nInstance(language)
  return function WrapperWithLanguage({ children }: { children: ReactNode }) {
    return (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
  }
}

const mockEventsState = vi.hoisted(() => ({
  events: [] as unknown[],
  error: null as Error | null,
  hasNextPage: false,
  isFetchingNextPage: false,
  isError: false,
  isFetchNextPageError: false,
  fetchNextPage: vi.fn(),
  refetch: vi.fn(),
}))

vi.mock("@/api/hooks/events", () => ({
  useEventsListQuery: () => ({
    events: mockEventsState.events,
    error: mockEventsState.error,
    hasNextPage: mockEventsState.hasNextPage,
    isFetchingNextPage: mockEventsState.isFetchingNextPage,
    isError: mockEventsState.isError,
    isFetchNextPageError: mockEventsState.isFetchNextPageError,
    fetchNextPage: mockEventsState.fetchNextPage,
    refetch: mockEventsState.refetch,
  }),
}))

const stubEventsHook = (events: unknown[], hasNextPage = false, isFetchingNextPage = false) => {
  mockEventsState.events = events
  mockEventsState.hasNextPage = hasNextPage
  mockEventsState.isFetchingNextPage = isFetchingNextPage
}

afterEach(() => {
  vi.restoreAllMocks()
  mockEventsState.events = []
  mockEventsState.error = null
  mockEventsState.hasNextPage = false
  mockEventsState.isFetchingNextPage = false
  mockEventsState.isError = false
  mockEventsState.isFetchNextPageError = false
  mockEventsState.fetchNextPage = vi.fn()
  mockEventsState.refetch = vi.fn()
})

describe("useMapEvents — empty", () => {
  it("returns empty events when the upstream returns []", () => {
    stubEventsHook([])
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    expect(result.current.events).toEqual([])
  })
})

describe("useMapEvents — cursor pagination", () => {
  it("exposes and requests the next event page when a cursor is available", () => {
    const fetchNextPage = vi.fn()
    mockEventsState.fetchNextPage = fetchNextPage
    stubEventsHook([], true)

    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })

    expect(result.current.hasMoreEvents).toBe(true)
    expect(result.current.isLoadingMoreEvents).toBe(false)
    act(() => result.current.loadMoreEvents())
    expect(fetchNextPage).toHaveBeenCalledOnce()
  })

  it("does not request another page when exhausted or already fetching", () => {
    const fetchNextPage = vi.fn()
    mockEventsState.fetchNextPage = fetchNextPage
    stubEventsHook([], false)

    const client = newClient()
    const exhausted = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    expect(exhausted.result.current.hasMoreEvents).toBe(false)
    act(() => exhausted.result.current.loadMoreEvents())
    expect(fetchNextPage).not.toHaveBeenCalled()
    exhausted.unmount()

    stubEventsHook([], true, true)
    const loading = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    expect(loading.result.current.isLoadingMoreEvents).toBe(true)
    act(() => loading.result.current.loadMoreEvents())
    expect(fetchNextPage).not.toHaveBeenCalled()
  })
})

describe("useMapEvents — building resolution", () => {
  it("maps a recognised event to its building geoCoords", () => {
    const fixture = [
      {
        id: "e1",
        title: "Lecture",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: "ГУК-305",
        location_en: null,
        participant_count: 12,
      },
    ]
    stubEventsHook(fixture)
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    expect(result.current.events).toHaveLength(1)
    const ev = result.current.events[0]!
    expect(ev.id).toBe("e1")
    expect(ev.title).toBe("Lecture")
    expect(ev.buildingId).toBe("ГУК")
    expect(ev.location).toBe("ГУК-305")
    expect(ev.participantCount).toBe(12)
    // geoCoords is a [lat, lng] tuple resolved from campusBuildings.
    expect(ev.geoCoords).toHaveLength(2)
    expect(typeof ev.geoCoords[0]).toBe("number")
    expect(typeof ev.geoCoords[1]).toBe("number")
  })

  it("falls back to location_en when location is empty", () => {
    const fixture = [
      {
        id: "e2",
        title: "Practice",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: null,
        location_en: "ПА-201",
        participant_count: null,
      },
    ]
    stubEventsHook(fixture)
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    expect(result.current.events).toHaveLength(1)
    expect(result.current.events[0]!.buildingId).toBe("ПА")
    expect(result.current.events[0]!.location).toBe("ПА-201")
    // Optional participantCount becomes undefined (not null) when missing.
    expect(result.current.events[0]!.participantCount).toBeUndefined()
  })

  it("skips events without any location", () => {
    const fixture = [
      {
        id: "skip",
        title: "Off-site",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: null,
        location_en: null,
      },
    ]
    stubEventsHook(fixture)
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    expect(result.current.events).toEqual([])
  })

  it("skips events whose location does not match the building-room pattern", () => {
    const fixture = [
      {
        id: "no-dash",
        title: "X",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        // "Спорт. зал" — no dash → parseBuildingRoom returns null.
        location: "Спорт. зал",
        location_en: null,
      },
      {
        id: "non-numeric-room",
        title: "Y",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        // Dash present but room must start with a digit.
        location: "ГУК-room",
        location_en: null,
      },
    ]
    stubEventsHook(fixture)
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    expect(result.current.events).toEqual([])
  })

  it("skips events whose building is not in BUILDING_IDS", () => {
    const fixture = [
      {
        id: "unknown-building",
        title: "External",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        // 'XX' is not a valid GUU building.
        location: "XX-101",
        location_en: null,
      },
    ]
    stubEventsHook(fixture)
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    expect(result.current.events).toEqual([])
  })

  it("skips a recognized building when the localized catalog has no matching entry", () => {
    vi.spyOn(campusData, "getCampusBuildings").mockReturnValue([])
    stubEventsHook([
      {
        id: "missing-catalog-entry",
        title: "Temporarily unavailable building",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: "ГУК-305",
        location_en: null,
      },
    ])

    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })

    expect(result.current.events).toEqual([])
  })

  it("preserves only valid events and drops invalid ones in mixed input", () => {
    const fixture = [
      {
        id: "ok-1",
        title: "Lecture",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: "ГУК-305",
        location_en: null,
      },
      {
        id: "skip-no-loc",
        title: "X",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: null,
        location_en: null,
      },
      {
        id: "ok-2",
        title: "Practice",
        starts_at: "2099-05-15T13:00:00Z",
        ends_at: "2099-05-15T15:00:00Z",
        location: "ПА-201",
        location_en: null,
      },
      {
        id: "skip-unknown",
        title: "External",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: "ZZ-1",
        location_en: null,
      },
    ]
    stubEventsHook(fixture)
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })
    const ids = result.current.events.map((e) => e.id)
    expect(ids).toEqual(["ok-1", "ok-2"])
  })

  it("resolves a building from location_original and displays the English location", () => {
    stubEventsHook([
      {
        id: "translated-en",
        title: "Open Lecture",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: "Main Building 305",
        location_en: "Main Building 305",
        location_original: "ГУК-305",
        participant_count: 18,
      },
    ])
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapperWithLanguage(client, "en"),
    })
    expect(result.current.events).toHaveLength(1)
    const ev = result.current.events[0]!
    expect(ev.id).toBe("translated-en")
    expect(ev.buildingId).toBe("ГУК")
    expect(ev.geoCoords).toEqual(
      campusData.getCampusBuildings("en").find((b) => b.letter === "ГУК")!.geoCoords
    )
    expect(ev.location).toBe("Main Building 305")
  })

  it("keeps events whose text names no campus building off the map in English", () => {
    stubEventsHook([
      {
        id: "off-campus-original",
        title: "Conference",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: "City Convention Center",
        location_en: "City Convention Center",
        location_original: "Городской центр",
      },
      {
        id: "translated-without-original",
        title: "Seminar",
        starts_at: "2099-05-15T13:00:00Z",
        ends_at: "2099-05-15T15:00:00Z",
        location: "Main Building 305",
        location_en: "Main Building 305",
        location_original: null,
      },
    ])
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapperWithLanguage(client, "en"),
    })
    expect(result.current.events).toEqual([])
  })

  it("falls back to displaying location_original when location and location_en are null", () => {
    stubEventsHook([
      {
        id: "original-only",
        title: "Workshop",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "2099-05-15T12:00:00Z",
        location: null,
        location_en: null,
        location_original: "ГУК-305",
      },
    ])
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapperWithLanguage(client, "en"),
    })
    expect(result.current.events).toHaveLength(1)
    const ev = result.current.events[0]!
    expect(ev.buildingId).toBe("ГУК")
    expect(ev.geoCoords).toEqual(
      campusData.getCampusBuildings("en").find((b) => b.letter === "ГУК")!.geoCoords
    )
    expect(ev.location).toBe("ГУК-305")
  })

  it.each(["", "   "])("treats a %j event location as absent", (blank) => {
    const event = {
      title: "Workshop",
      starts_at: "2099-05-15T10:00:00Z",
      ends_at: "2099-05-15T12:00:00Z",
    }
    stubEventsHook([
      // Only the translation was filled in; the untranslated text stays blank.
      {
        ...event,
        id: "blank-original",
        location: blank,
        location_en: "ПА-201",
        location_original: blank,
      },
      {
        ...event,
        id: "blank-localized",
        location: blank,
        location_en: "Main Building 305",
        location_original: "ГУК-305",
      },
      { ...event, id: "blank-everywhere", location: blank, location_en: blank },
    ])
    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapperWithLanguage(client, "en"),
    })
    expect(result.current.events.map(({ id, location }) => [id, location])).toEqual([
      ["blank-original", "ПА-201"],
      ["blank-localized", "Main Building 305"],
    ])
  })
})

describe("useMapEvents — error state", () => {
  it("returns isError and forwards refetch", () => {
    const refetch = vi.fn()
    mockEventsState.isError = true
    mockEventsState.refetch = refetch
    stubEventsHook([])

    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })

    expect(result.current.isError).toBe(true)
    expect(result.current.isFetchNextPageError).toBe(false)
    act(() => {
      result.current.refetch()
    })
    expect(refetch).toHaveBeenCalledOnce()
  })

  it("returns isFetchNextPageError and forwards fetchNextPage", () => {
    const fetchNextPage = vi.fn()
    mockEventsState.isError = true
    mockEventsState.isFetchNextPageError = true
    mockEventsState.fetchNextPage = fetchNextPage
    stubEventsHook([], true)

    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })

    expect(result.current.isError).toBe(true)
    expect(result.current.isFetchNextPageError).toBe(true)
    act(() => {
      result.current.loadMoreEvents()
    })
    expect(fetchNextPage).toHaveBeenCalledOnce()
  })
})

describe("useMapEvents — ended event filtering", () => {
  it("omits events whose ends_at is in the past while keeping ongoing and future events", () => {
    const now = Date.now()
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()
    stubEventsHook([
      {
        id: "ended",
        title: "Finished Lecture",
        starts_at: iso(-2 * 60 * 60_000),
        ends_at: iso(-5 * 60_000),
        location: "ГУК-305",
        location_en: null,
      },
      {
        id: "ongoing",
        title: "Live Workshop",
        starts_at: iso(-30 * 60_000),
        ends_at: iso(30 * 60_000),
        location: "ГУК-305",
        location_en: null,
      },
      {
        id: "future",
        title: "Upcoming Seminar",
        starts_at: iso(60 * 60_000),
        ends_at: iso(2 * 60 * 60_000),
        location: "ПА-201",
        location_en: null,
      },
    ])

    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })

    expect(result.current.events.map((e) => e.id)).toEqual(["ongoing", "future"])
  })

  it("removes an event when the minute clock crosses its ends_at boundary", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2099-05-15T11:59:30Z"))
      stubEventsHook([
        {
          id: "ending-soon",
          title: "Closing Lecture",
          starts_at: "2099-05-15T10:00:00Z",
          ends_at: "2099-05-15T12:00:00Z",
          location: "ГУК-305",
          location_en: null,
        },
      ])

      const client = newClient()
      const { result, unmount } = renderHook(() => useMapEvents(), {
        wrapper: wrapper(client),
      })
      try {
        expect(result.current.events.map((e) => e.id)).toEqual(["ending-soon"])
        act(() => {
          vi.advanceTimersByTime(31_000)
        })
        expect(result.current.events).toEqual([])
      } finally {
        unmount()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps events whose ends_at is unparseable", () => {
    stubEventsHook([
      {
        id: "empty-end",
        title: "Open Hours",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "",
        location: "ГУК-305",
        location_en: null,
      },
      {
        id: "invalid-end",
        title: "TBD Talk",
        starts_at: "2099-05-15T10:00:00Z",
        ends_at: "invalid",
        location: "ПА-201",
        location_en: null,
      },
    ])

    const client = newClient()
    const { result } = renderHook(() => useMapEvents(), {
      wrapper: wrapper(client),
    })

    expect(result.current.events.map((e) => e.id)).toEqual(["empty-end", "invalid-end"])
  })
})
