/**
 * Boundary contracts of `useMyEventsPageQuery`: the transport request, the
 * response checks, and which sessions may fetch or publish a private page.
 * The generated SDK call is stubbed so each response and identity is exact.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@/api/client"
import * as sdk from "@/api/generated/sdk.gen"
import { useMyEventsPageQuery } from "@/api/hooks/events"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import type { Event } from "@/types/Event"

type PageParams = Parameters<typeof useMyEventsPageQuery>[0]
type Page = {
  items: Event[]
  total: null
  limit: number
  cursor: string | null
  next_cursor: string | null
  has_more: boolean
}

const setIdentity = (id: string | null) => {
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  useAuthStore.setState({ user: id === null ? null : ({ id } as UserState), loading: false })
}

const makeEvent = (id: string): Event => ({
  id,
  title: `Event ${id}`,
  created_at: "2026-01-01T00:00:00Z",
  created_by: "owner",
  ends_at: "2026-12-10T11:00:00Z",
  starts_at: "2026-12-10T10:00:00Z",
  is_active: true,
  is_registered: true,
  participant_count: 4,
  my_qr_token: null,
})

const firstPage = (overrides: Partial<Page> = {}): Page => ({
  items: [makeEvent("event-a")],
  total: null,
  limit: 12,
  cursor: null,
  next_cursor: null,
  has_more: false,
  ...overrides,
})

const params: PageParams = { language: "en", sort: "newest_desc", cursor: null }

const makeWrapper = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

const stubPageRequest = (response: unknown) =>
  vi.spyOn(sdk, "myEventsPageApiV1EventsMyPageGet").mockResolvedValue(response as never)

beforeEach(() => {
  localStorage.clear()
  setIdentity("account-a")
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setIdentity(null)
  localStorage.clear()
})

describe("My Events page request", () => {
  it("sends a first page that throws on HTTP errors and accepts only 2xx statuses", async () => {
    const spy = stubPageRequest({ status: 200, data: firstPage() })
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useMyEventsPageQuery(params), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    const request = spy.mock.calls[0]?.[0] as unknown as {
      query: Record<string, unknown>
      throwOnError: boolean
      validateStatus: (status: number) => boolean
    }
    expect(request.throwOnError).toBe(true)
    expect(request.query).not.toHaveProperty("cursor")
    expect([199, 200, 299, 300, 304].map((status) => request.validateStatus(status))).toEqual([
      false,
      true,
      true,
      false,
      false,
    ])
    client.clear()
  })

  it("reloads the page when the events queries are invalidated", async () => {
    const spy = stubPageRequest({ status: 200, data: firstPage() })
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useMyEventsPageQuery(params), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    // Registering for an event invalidates this prefix.
    await act(() => client.invalidateQueries({ queryKey: ["events"] }))

    expect(spy).toHaveBeenCalledTimes(2)
    client.clear()
  })

  it.each([
    ["a status of 300", { status: 300, data: firstPage() }, "Unexpected my-events page status"],
    ["no status", { data: firstPage() }, "Unexpected my-events page status"],
    [
      "a payload that is not a page",
      { status: 200, data: { ...firstPage(), items: "nope" } },
      "Invalid my-events page response",
    ],
    [
      "a page with an unexpected size",
      { status: 200, data: firstPage({ limit: 11 }) },
      "Invalid my-events page response",
    ],
  ])("rejects %s", async (_name, response, message) => {
    stubPageRequest(response)
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useMyEventsPageQuery(params), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe(message)
    expect(result.current.data).toBeUndefined()
    client.clear()
  })

  it("rejects a continuation that claims more pages without a next cursor", async () => {
    stubPageRequest({
      status: 200,
      data: firstPage({ cursor: "page-2", has_more: true, next_cursor: null }),
    })
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useMyEventsPageQuery({ ...params, cursor: "page-2" }), {
      wrapper,
    })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe("Invalid my-events page response")
    client.clear()
  })

  it("accepts items with a string or null location_original", async () => {
    stubPageRequest({
      status: 200,
      data: {
        ...firstPage(),
        items: [
          { ...makeEvent("event-str"), location_original: "ГУК-305" },
          { ...makeEvent("event-null"), location_original: null },
        ],
      },
    })
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useMyEventsPageQuery(params), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.items).toHaveLength(2)
    expect(result.current.data?.items).toMatchObject([
      { id: "event-str", location_original: "ГУК-305" },
      { id: "event-null", location_original: null },
    ])
    client.clear()
  })

  it("rejects an item with a non-string location_original", async () => {
    stubPageRequest({
      status: 200,
      data: {
        ...firstPage(),
        items: [{ ...makeEvent("event-bad"), location_original: 123 }],
      },
    })
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useMyEventsPageQuery(params), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe("Invalid my-events page response")
    expect(result.current.data).toBeUndefined()
    client.clear()
  })
})

describe("My Events page ownership", () => {
  const pageQueryFn = (client: QueryClient) => {
    const queryFn = client.getQueryCache().getAll()[0]?.options.queryFn
    if (typeof queryFn !== "function") throw new Error("Expected a page query function")
    return () => Promise.resolve(queryFn({ signal: new AbortController().signal } as never))
  }

  it.each([
    [
      "another account signs in without a session change",
      () =>
        act(() =>
          useAuthStore.setState({ user: { id: "account-b" } as UserState, loading: false })
        ),
    ],
    ["the account signs out", () => act(() => setIdentity(null))],
    ["the code runs on the server", () => vi.stubGlobal("window", undefined)],
  ])("refuses to send a page request after %s", async (_name, changeOwnership) => {
    const spy = stubPageRequest({ status: 200, data: firstPage() })
    const { client, wrapper } = makeWrapper()
    renderHook(() => useMyEventsPageQuery(params, { enabled: false }), { wrapper })
    const run = pageQueryFn(client)

    try {
      changeOwnership()
      await expect(run()).rejects.toMatchObject({ name: "AbortError", message: "Session changed" })
      expect(spy).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      client.clear()
    }
  })

  it("refuses to send a page request for a query that belongs to no account", async () => {
    setIdentity(null)
    const spy = stubPageRequest({ status: 200, data: firstPage() })
    const { client, wrapper } = makeWrapper()
    renderHook(() => useMyEventsPageQuery(params, { enabled: false }), { wrapper })
    const run = pageQueryFn(client)

    await expect(run()).rejects.toMatchObject({ name: "AbortError", message: "Session changed" })
    expect(spy).not.toHaveBeenCalled()
    client.clear()
  })

  it("reports a session change that happens while the request is in flight", async () => {
    let release!: (response: unknown) => void
    const response = new Promise<unknown>((resolve) => {
      release = resolve
    })
    const spy = vi
      .spyOn(sdk, "myEventsPageApiV1EventsMyPageGet")
      .mockImplementation(() => response as never)
    const { client, wrapper } = makeWrapper()
    renderHook(() => useMyEventsPageQuery(params, { enabled: false }), { wrapper })
    const inFlight = pageQueryFn(client)()

    await act(async () => {
      invalidateSessionEpoch()
    })
    release({ status: 200, data: firstPage() })

    await expect(inFlight).rejects.toMatchObject({ name: "AbortError", message: "Session changed" })
    expect(spy).toHaveBeenCalledOnce()
    client.clear()
  })

  it("does not fetch for a signed-out visitor", async () => {
    setIdentity(null)
    const spy = stubPageRequest({ status: 200, data: firstPage() })
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useMyEventsPageQuery(params), { wrapper })

    await act(async () => undefined)

    expect(result.current.status).toBe("pending")
    expect(result.current.fetchStatus).toBe("idle")
    expect(spy).not.toHaveBeenCalled()
    client.clear()
  })

  it("accepts a full page of 12 events and refetches on remount even with infinite staleTime", async () => {
    const fullItems = Array.from({ length: 12 }, (_, index) => makeEvent(`event-${index}`))
    const spy = stubPageRequest({ status: 200, data: firstPage({ items: fullItems }) })
    const { client, wrapper } = makeWrapper()

    const first = renderHook(() => useMyEventsPageQuery(params, { staleTime: Infinity }), {
      wrapper,
    })
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true))
    expect(first.result.current.data?.items).toHaveLength(12)
    expect(spy).toHaveBeenCalledTimes(1)

    first.unmount()
    const second = renderHook(() => useMyEventsPageQuery(params, { staleTime: Infinity }), {
      wrapper,
    })
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2))
    expect(second.result.current.data?.items).toHaveLength(12)
    client.clear()
  })
})
