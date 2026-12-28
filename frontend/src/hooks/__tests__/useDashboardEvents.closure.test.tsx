import { QueryClient } from "@tanstack/react-query"
import type { PropsWithChildren } from "react"
import { describe, expect, it, vi } from "vitest"
import type { Event } from "@/types/Event"

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }))

vi.mock("@/api/client", () => ({ default: { get: mockGet } }))

import {
  createDashboardEventsQueryKey,
  createDashboardEventsQueryOptions,
  prefetchDashboardEvents,
  projectDashboardEventsSnapshot,
  useDashboardEvents,
} from "../useDashboardEvents"
import { QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { etagCache } from "@/api/interceptors/etagCache"

const ruDashboardEventsKey = createDashboardEventsQueryKey("ru")
const enDashboardEventsKey = createDashboardEventsQueryKey("en")

const event = (
  id: string,
  starts_at = "2026-01-15T10:00:00.000Z",
  location?: string | null
): Event => ({
  created_at: "2026-01-01T00:00:00.000Z",
  created_by: "event-owner-private-sentinel",
  ends_at: "2026-01-15T11:00:00.000Z",
  is_active: true,
  is_registered: true,
  my_qr_token: "attendance-private-sentinel",
  ...(location === undefined ? {} : { location }),
  id,
  starts_at,
  title: id,
})
const dashboardEvent = (id: string, starts_at: string, location?: string | null) => ({
  id,
  title: id,
  starts_at,
  ends_at: "2026-01-15T11:00:00.000Z",
  ...(location === undefined ? {} : { location }),
})

const context = (client: QueryClient, signal?: AbortSignal) => ({
  client,
  queryKey: ruDashboardEventsKey,
  signal: signal ?? new AbortController().signal,
  meta: undefined,
})

describe("useDashboardEvents closure", () => {
  it("normalizes, filters, sorts, and caps successful event responses", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    mockGet.mockResolvedValueOnce({
      status: 200,
      data: {
        items: [
          event("late", "2026-02-02"),
          null,
          { ...event("missing"), starts_at: undefined } as unknown as Event,
          event("early", "2026-01-01"),
        ],
      },
    })

    const out = await options.queryFn(context(client))
    expect(out.items.map((item) => item.id)).toEqual(["early", "late"])
    expect(mockGet).toHaveBeenCalledWith(
      "/events",
      expect.objectContaining({
        params: { is_active: true, limit: 50, lang: "ru" },
        etagCacheKey: "dashboard:events:ru",
      })
    )
    const request = mockGet.mock.calls[0]?.[1] as { validateStatus: (status: number) => boolean }
    expect(request.validateStatus(200)).toBe(true)
    expect(request.validateStatus(304)).toBe(true)
    expect(request.validateStatus(302)).toBe(false)
    expect(request.validateStatus(399)).toBe(false)
    expect(request.validateStatus(400)).toBe(false)
  })

  it("safely sorts truthy non-string start values from an unvalidated API response", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    mockGet.mockResolvedValueOnce({
      status: 200,
      data: {
        items: [
          { ...event("numeric-late"), starts_at: 20 } as unknown as Event,
          { ...event("numeric-early"), starts_at: 10 } as unknown as Event,
        ],
      },
    })

    await expect(options.queryFn(context(client))).resolves.toEqual({
      items: [
        expect.objectContaining({ id: "numeric-early" }),
        expect.objectContaining({ id: "numeric-late" }),
      ],
    })
  })

  it("returns the cached snapshot for 304 and throws when 304 arrives without cache", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    const previous = { items: [event("cached", "2026-01-01")] }
    client.setQueryData(ruDashboardEventsKey, previous)

    mockGet.mockResolvedValueOnce({ status: 304, data: undefined })
    await expect(options.queryFn(context(client))).resolves.toEqual({
      items: [dashboardEvent("cached", "2026-01-01")],
    })

    client.removeQueries({ queryKey: ruDashboardEventsKey })
    mockGet.mockResolvedValueOnce({ status: 304, data: undefined })
    await expect(options.queryFn(context(client))).rejects.toThrow("304 Not Modified")
  })

  it("projects a fetched event without an end as a single instant", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    mockGet.mockResolvedValueOnce({
      status: 200,
      data: { items: [{ ...event("open-ended"), ends_at: undefined } as unknown as Event] },
    })

    await expect(options.queryFn(context(client))).resolves.toEqual({
      items: [{ id: "open-ended", title: "open-ended", starts_at: "2026-01-15T10:00:00.000Z" }],
    })
  })

  it("projects valid display fields and rejects malformed cached snapshots", () => {
    expect(
      projectDashboardEventsSnapshot({
        items: [event("projected", "2026-03-01", null)],
      })
    ).toEqual({
      items: [
        {
          id: "projected",
          title: "projected",
          starts_at: "2026-03-01",
          ends_at: "2026-01-15T11:00:00.000Z",
          location: null,
        },
      ],
    })
    expect(
      projectDashboardEventsSnapshot({
        items: [{ id: "missing-title", starts_at: "2026-03-01" }],
      })
    ).toBeUndefined()
    expect(
      projectDashboardEventsSnapshot({
        items: [{ id: "bad-location", title: "Bad", starts_at: "2026-03-01", location: 7 }],
      })
    ).toBeUndefined()

    expect(projectDashboardEventsSnapshot({ items: [event("no-location")] })).toEqual({
      items: [dashboardEvent("no-location", "2026-01-15T10:00:00.000Z")],
    })
    expect(
      projectDashboardEventsSnapshot({ items: [event("string-location", "2026-03-01", "Hall A")] })
    ).toEqual({
      items: [dashboardEvent("string-location", "2026-03-01", "Hall A")],
    })

    // Snapshots stored before the end was kept have no ends_at and stay valid.
    expect(
      projectDashboardEventsSnapshot({
        items: [{ id: "legacy", title: "Legacy", starts_at: "2026-03-01" }],
      })
    ).toEqual({ items: [{ id: "legacy", title: "Legacy", starts_at: "2026-03-01" }] })

    const validEvent = event("valid")
    const invalidSnapshots: unknown[] = [
      { items: [{ ...validEvent, ends_at: 7 }] },
      null,
      [],
      {},
      { items: undefined },
      { items: { invalid: true } },
      { items: [null] },
      { items: ["not-an-event"] },
      { items: [{ ...validEvent, id: 7 }] },
      { items: [{ ...validEvent, title: null }] },
      { items: [{ ...validEvent, starts_at: 7 }] },
      { items: [{ ...validEvent, location: false }] },
      { items: [validEvent, { ...validEvent, title: 7 }] },
    ]
    for (const invalidSnapshot of invalidSnapshots) {
      expect(projectDashboardEventsSnapshot(invalidSnapshot)).toBeUndefined()
    }
  })

  it("rejects malformed item collections and prefetches through the canonical options", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)

    mockGet.mockResolvedValueOnce({ status: 200, data: null })
    await expect(options.queryFn(context(client))).resolves.toEqual({ items: [] })

    mockGet.mockResolvedValueOnce({ status: 200, data: { items: { invalid: true } } })
    await expect(options.queryFn(context(client))).resolves.toEqual({ items: [] })

    mockGet.mockResolvedValueOnce({
      status: 200,
      data: { items: [event("prefetched", "2026-03-01")] },
    })
    await expect(prefetchDashboardEvents(client)).resolves.toBeUndefined()
    expect(client.getQueryData(ruDashboardEventsKey)).toEqual({
      items: [dashboardEvent("prefetched", "2026-03-01")],
    })
  })

  it("falls back after non-aborted errors and rethrows abort/no-cache errors", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    const fallback = { items: [event("fallback", "2026-01-01")] }
    client.setQueryData(ruDashboardEventsKey, fallback)
    mockGet.mockRejectedValueOnce(new Error("temporary"))
    await expect(options.queryFn(context(client))).resolves.toEqual({
      items: [dashboardEvent("fallback", "2026-01-01")],
    })

    client.removeQueries({ queryKey: ruDashboardEventsKey })
    const aborted = new Error("aborted")
    const controller = new AbortController()
    controller.abort()
    mockGet.mockRejectedValueOnce(aborted)
    await expect(options.queryFn(context(client, controller.signal))).rejects.toBe(aborted)

    const uncached = new Error("uncached")
    mockGet.mockRejectedValueOnce(uncached)
    await expect(options.queryFn(context(client))).rejects.toBe(uncached)
  })

  it("exposes stable query options and select/placeholder transforms", () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    const snapshot = { items: [event("one")] }
    expect(options.queryKey).toBe(ruDashboardEventsKey)
    expect(options.select(snapshot)).toEqual(snapshot.items)
    expect(options.placeholderData(snapshot)).toBe(snapshot)
    expect(options.placeholderData(undefined)).toBeUndefined()
    expect(options.staleTime).toBe(120_000)
    expect(options.gcTime).toBe(1_800_000)
  })
})

function DashboardEventsProbe() {
  const { data, isFetching, refetch } = useDashboardEvents()
  return (
    <div>
      <output aria-label="events-ids">{data?.map((item) => item.id).join(",") ?? ""}</output>
      <output aria-label="events-fetching">{String(isFetching)}</output>
      <button type="button" onClick={() => void refetch()}>
        Refetch events
      </button>
    </div>
  )
}

describe("useDashboardEvents edge contracts", () => {
  // Verify strict key projection, 30-item cap, ETag eviction, abort priority, and QueryClient rebinding.
  it("omits undefined optional fields instead of materializing undefined own keys", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    mockGet.mockResolvedValueOnce({
      status: 200,
      data: {
        items: [
          {
            id: "minimal",
            title: "Minimal",
            starts_at: "2026-01-15T10:00:00.000Z",
            ends_at: undefined,
            location: undefined,
          },
        ],
      },
    })

    const fetched = await options.queryFn(context(client))
    expect(fetched).toStrictEqual({
      items: [{ id: "minimal", title: "Minimal", starts_at: "2026-01-15T10:00:00.000Z" }],
    })
    expect("ends_at" in fetched.items[0]!).toBe(false)
    expect("location" in fetched.items[0]!).toBe(false)

    const projected = projectDashboardEventsSnapshot({
      items: [
        {
          id: "legacy",
          title: "Legacy",
          starts_at: "2026-03-01",
          ends_at: undefined,
          location: undefined,
        },
      ],
    })
    expect(projected).toStrictEqual({
      items: [{ id: "legacy", title: "Legacy", starts_at: "2026-03-01" }],
    })
    expect("ends_at" in projected!.items[0]!).toBe(false)
    expect("location" in projected!.items[0]!).toBe(false)
  })

  it("caps sorted dashboard events to the earliest 30 entries", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    const unsorted = Array.from({ length: 35 }, (_, index) => {
      const rank = 35 - index
      const suffix = String(rank).padStart(2, "0")
      return event(`ev-${suffix}`, `2026-01-${suffix}T10:00:00.000Z`)
    })
    mockGet.mockResolvedValueOnce({ status: 200, data: { items: unsorted } })

    const out = await options.queryFn(context(client))
    expect(out.items).toHaveLength(30)
    expect(out.items[0]?.id).toBe("ev-01")
    expect(out.items[29]?.id).toBe("ev-30")
  })

  it("evicts the stored etag entry when 304 arrives without cached events", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    etagCache.set("dashboard:events:ru", '"stale-dashboard-etag"')
    mockGet.mockResolvedValueOnce({ status: 304, data: undefined })

    await expect(options.queryFn(context(client))).rejects.toThrow("304 Not Modified")
    expect(etagCache.get("dashboard:events:ru")).toBeUndefined()
  })

  it("rethrows aborted requests even when a cached snapshot exists", async () => {
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client)
    client.setQueryData(ruDashboardEventsKey, { items: [event("cached", "2026-01-01")] })

    const aborted = new Error("aborted with cache")
    const controller = new AbortController()
    controller.abort()
    mockGet.mockRejectedValueOnce(aborted)

    await expect(options.queryFn(context(client, controller.signal))).rejects.toBe(aborted)
  })

  it("rebinds query options when QueryClientProvider switches to a new QueryClient", async () => {
    mockGet.mockClear()
    const clientA = new QueryClient()
    const clientB = new QueryClient()
    clientA.setQueryData(enDashboardEventsKey, {
      items: [dashboardEvent("event-a", "2026-01-01T00:00:00.000Z")],
    })
    clientB.setQueryData(
      enDashboardEventsKey,
      { items: [dashboardEvent("event-b", "2026-02-01T00:00:00.000Z")] },
      { updatedAt: 0 }
    )
    mockGet.mockResolvedValue({ status: 304, data: undefined })

    const { rerender } = render(
      <QueryClientProvider client={clientA}>
        <DashboardEventsProbe />
      </QueryClientProvider>
    )
    expect(screen.getByLabelText("events-ids")).toHaveTextContent("event-a")

    rerender(
      <QueryClientProvider client={clientB}>
        <DashboardEventsProbe />
      </QueryClientProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Refetch events" }))

    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByLabelText("events-ids")).toHaveTextContent("event-b"))
  })

  it("respects explicit language override and SSR language getter", async () => {
    mockGet.mockClear()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    mockGet.mockResolvedValueOnce({ status: 200, data: { items: [event("en-explicit")] } })
    const explicit = renderHook(() => useDashboardEvents("en"), { wrapper })
    await waitFor(() => expect(explicit.result.current.data?.[0]?.id).toBe("en-explicit"))
    expect(mockGet).toHaveBeenCalledWith(
      "/events",
      expect.objectContaining({
        params: { is_active: true, limit: 50, lang: "en" },
        etagCacheKey: "dashboard:events:en",
      })
    )
    explicit.unmount()

    const previousGetter = globalThis.__ssrLangGetter__
    globalThis.__ssrLangGetter__ = () => "ru"
    try {
      mockGet.mockResolvedValueOnce({ status: 200, data: { items: [event("ru-ssr")] } })
      const ssr = renderHook(() => useDashboardEvents(), { wrapper })
      await waitFor(() => expect(ssr.result.current.data?.[0]?.id).toBe("ru-ssr"))
      expect(mockGet).toHaveBeenLastCalledWith(
        "/events",
        expect.objectContaining({
          params: { is_active: true, limit: 50, lang: "ru" },
          etagCacheKey: "dashboard:events:ru",
        })
      )
      ssr.unmount()
    } finally {
      globalThis.__ssrLangGetter__ = previousGetter
    }

    const prefetchClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mockGet.mockResolvedValueOnce({ status: 200, data: { items: [event("en-prefetched")] } })
    await prefetchDashboardEvents(prefetchClient, "en")
    expect(prefetchClient.getQueryData(enDashboardEventsKey)).toEqual({
      items: [dashboardEvent("en-prefetched", "2026-01-15T10:00:00.000Z")],
    })
  })
})
