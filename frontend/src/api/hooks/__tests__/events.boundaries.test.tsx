/**
 * Boundary contracts of `src/api/hooks/events.ts`: the response-status limits,
 * the runtime shape guards for cached and fetched pages, and the work done for
 * a profile bootstrap that is still pending. The generated SDK is mocked so
 * every response is controlled exactly.
 */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { startProfileBootstrap } from "@/hooks/auth/profileBootstrapActivity"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import type { Event } from "@/types/Event"

const allEventsMock = vi.fn<(...args: unknown[]) => Promise<unknown>>()
const myEventsMock = vi.fn<(...args: unknown[]) => Promise<unknown>>()
const getEventMock = vi.fn<(...args: unknown[]) => Promise<unknown>>()

vi.mock("@/api/generated/sdk.gen", () => ({
  allEventsApiV1EventsGet: (...args: unknown[]) => allEventsMock(...args),
  myEventsApiV1EventsMyGet: (...args: unknown[]) => myEventsMock(...args),
  getEventApiV1EventsEventIdGet: (...args: unknown[]) => getEventMock(...args),
}))

import {
  eventDetailQueryOptions,
  eventsListQueryKey,
  myEventsQueryKey,
  prefetchEventsListQuery,
  useEventsListQuery,
  useMyEventsQuery,
  useSuspenseMyEventsQuery,
} from "@/api/hooks/events"

const makeEvent = (id: string, title = `Event ${id}`): Event =>
  ({
    id,
    title,
    created_at: "2026-01-15T10:00:00.000Z",
    created_by: "teacher-1",
    starts_at: "2026-01-20T10:00:00.000Z",
    ends_at: "2026-01-20T12:00:00.000Z",
    is_active: true,
  }) as unknown as Event

const listPage = (items: Event[]) => ({
  items,
  total: items.length,
  limit: 12,
  cursor: null,
  next_cursor: null,
  has_more: false,
})

const freshClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })

const makeWrapper = (queryClient: QueryClient) => {
  const Wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return Wrapper
}

beforeEach(() => {
  useAuthStore.setState({ user: { id: "feed-test-user" } as UserState, loading: false })
  allEventsMock.mockReset()
  myEventsMock.mockReset()
  getEventMock.mockReset()
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  onlineManager.setOnline(true)
  useAuthStore.setState({ user: null, loading: true })
  window.localStorage.clear()
})

describe("events list response boundaries", () => {
  it.each([199, 300])("rejects a list response with status %i", async (status) => {
    allEventsMock.mockResolvedValue({ status, data: listPage([makeEvent("rejected")]) })

    const { result } = renderHook(() => useEventsListQuery({ language: "ru" }), {
      wrapper: makeWrapper(freshClient()),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe("Unexpected events list response status")
    expect(result.current.events).toEqual([])
  })

  it("rejects a callable payload even when it exposes an items array", async () => {
    allEventsMock.mockResolvedValue({
      status: 200,
      data: Object.assign(() => undefined, { items: [makeEvent("callable")] }),
    })

    const { result } = renderHook(() => useEventsListQuery({ language: "ru" }), {
      wrapper: makeWrapper(freshClient()),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe("Invalid events list response")
    expect(result.current.events).toEqual([])
  })

  it("rejects a 304 whose cached query has no pages", async () => {
    const filters = { language: "ru" }
    const queryClient = freshClient()
    queryClient.setQueryData(
      eventsListQueryKey(filters),
      { pages: [], pageParams: [] },
      { updatedAt: 0 }
    )
    allEventsMock.mockResolvedValue({ status: 304, data: undefined })

    const { result } = renderHook(() => useEventsListQuery(filters), {
      wrapper: makeWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe("304 response has no cached events page")
  })

  it("does not send an order or activity parameter unless one was requested", async () => {
    allEventsMock.mockResolvedValue({ status: 200, data: listPage([]) })

    const { result } = renderHook(() => useEventsListQuery({ language: "ru" }), {
      wrapper: makeWrapper(freshClient()),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const request = allEventsMock.mock.calls[0]?.[0] as { query: Record<string, unknown> }
    expect(request.query).not.toHaveProperty("order")
    expect(request.query).not.toHaveProperty("is_active")
  })

  it("keeps only plain page and item objects when merging cached pages", () => {
    const filters = { language: "ru" }
    const valid = makeEvent("plain-object")
    const queryClient = freshClient()
    queryClient.setQueryData(eventsListQueryKey(filters), {
      pages: [
        null,
        42,
        "page",
        Object.assign(() => undefined, { items: [makeEvent("from-callable-page")] }),
        Object.assign([], { items: [makeEvent("from-array-page")] }),
        {
          items: [
            Object.assign(() => undefined, { id: "callable-item" }),
            Object.assign([], { id: "array-item" }),
            valid,
          ],
        },
      ],
      pageParams: [null, null, null, null, null, null],
    } as never)

    const { result } = renderHook(() => useEventsListQuery(filters, { enabled: false }), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.events).toEqual([valid])
  })
})

describe("my-events response boundaries", () => {
  const params = { language: "ru", userId: "boundary-user" }

  it.each([199, 300])("rejects a my-events response with status %i", async (status) => {
    myEventsMock.mockResolvedValue({ status, data: [makeEvent("rejected")] })

    const { result } = renderHook(() => useMyEventsQuery(params), {
      wrapper: makeWrapper(freshClient()),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe("Unexpected my-events response status")
  })

  it.each([199, 300])("rejects a suspense my-events response with status %i", async (status) => {
    const queryClient = freshClient()
    const queryKey = myEventsQueryKey(params)
    queryClient.setQueryData(queryKey, [makeEvent("cached")], { updatedAt: 0 })
    myEventsMock.mockResolvedValue({ status, data: [makeEvent("rejected")] })

    renderHook(() => useSuspenseMyEventsQuery(params), { wrapper: makeWrapper(queryClient) })

    await waitFor(() =>
      expect(queryClient.getQueryState(queryKey)?.error).toEqual(
        expect.objectContaining({ message: "Unexpected my-events response status" })
      )
    )
  })

  it("keeps the query successful when a 304 reuses the cached list", async () => {
    const cached = [makeEvent("cached")]
    const queryClient = freshClient()
    queryClient.setQueryData(myEventsQueryKey(params), cached, { updatedAt: 0 })
    myEventsMock.mockResolvedValue({ status: 304, data: undefined })

    const { result } = renderHook(() => useMyEventsQuery(params), {
      wrapper: makeWrapper(queryClient),
    })

    await waitFor(() => expect(myEventsMock).toHaveBeenCalledOnce())
    await waitFor(() => expect(result.current.isFetching).toBe(false))
    expect(result.current.isError).toBe(false)
    expect(result.current.error).toBeNull()
    expect(result.current.data).toBe(cached)
  })

  it("keeps the suspense query successful when a 304 reuses the cached list", async () => {
    const cached = [makeEvent("cached")]
    const queryClient = freshClient()
    const queryKey = myEventsQueryKey(params)
    queryClient.setQueryData(queryKey, cached, { updatedAt: 0 })
    myEventsMock.mockResolvedValue({ status: 304, data: undefined })

    renderHook(() => useSuspenseMyEventsQuery(params), { wrapper: makeWrapper(queryClient) })

    await waitFor(() => expect(myEventsMock).toHaveBeenCalledOnce())
    await waitFor(() => expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe("idle"))
    expect(queryClient.getQueryState(queryKey)?.status).toBe("success")
    expect(queryClient.getQueryState(queryKey)?.error).toBeNull()
  })
})

describe("event detail response boundaries", () => {
  it.each([199, 300])("rejects a detail response with status %i", async (status) => {
    getEventMock.mockResolvedValue({ status, data: makeEvent("detail") })

    await expect(
      eventDetailQueryOptions("detail", "en").queryFn({ signal: undefined })
    ).rejects.toThrow("Unexpected event detail response status")
  })

  it("rejects a detail response without a numeric status", async () => {
    getEventMock.mockResolvedValue({ data: makeEvent("detail") })

    await expect(
      eventDetailQueryOptions("detail", "en").queryFn({ signal: undefined })
    ).rejects.toThrow("Unexpected event detail response status")
  })
})

describe("prefetchEventsListQuery", () => {
  it("still prefetches while rendering on the server with a profile bootstrap pending", async () => {
    const queryClient = freshClient()
    const lease = startProfileBootstrap(queryClient)
    allEventsMock.mockResolvedValue({ status: 200, data: listPage([makeEvent("server")]) })
    vi.stubGlobal("window", undefined)

    try {
      await prefetchEventsListQuery(queryClient, { language: "en" })
    } finally {
      vi.unstubAllGlobals()
      lease.finish()
    }

    expect(allEventsMock).toHaveBeenCalledOnce()
    expect(queryClient.getQueryData(eventsListQueryKey({ language: "en" }))).toBeDefined()
  })

  it("cancels only its own request when it resumes into a pending profile bootstrap", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    queryClient.mount()
    const filters = { language: "en" }
    const queryKey = eventsListQueryKey(filters)
    // Another list whose key merely extends this one (an extra order filter) must keep running.
    const siblingKey = ["events", "list", { ...queryKey[2], order: "starts_at" }] as const
    let finishSibling!: (value: string) => void
    const siblingPending = new Promise<string>((resolve) => {
      finishSibling = resolve
    })
    const sibling = queryClient.fetchQuery({ queryKey: siblingKey, queryFn: () => siblingPending })
    const unrelatedKey = ["events", "detail", "unrelated", "en"] as const
    queryClient.setQueryData(unrelatedKey, makeEvent("unrelated"))
    allEventsMock.mockResolvedValue({ status: 200, data: listPage([makeEvent("never-fetched")]) })

    onlineManager.setOnline(false)
    void prefetchEventsListQuery(queryClient, filters)
    await waitFor(() => expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe("paused"))
    const lease = startProfileBootstrap(queryClient)
    try {
      await act(async () => {
        onlineManager.setOnline(true)
      })
      await waitFor(() => expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe("idle"))

      expect(allEventsMock).not.toHaveBeenCalled()
      // The cancelled request reverts to its pre-fetch state instead of recording a failure.
      expect(queryClient.getQueryState(queryKey)?.status).toBe("pending")
      expect(queryClient.getQueryState(queryKey)?.error).toBeNull()
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(siblingKey)?.fetchStatus).toBe("fetching")
      expect(queryClient.getQueryState(siblingKey)?.isInvalidated).toBe(false)
      expect(queryClient.getQueryState(unrelatedKey)?.isInvalidated).toBe(false)
      finishSibling("sibling done")
      await expect(sibling).resolves.toBe("sibling done")
    } finally {
      lease.finish()
      queryClient.unmount()
    }
  })
})
