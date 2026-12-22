/**
 * `useEventNavigation` derives neighbours from the cached event lists. It must
 * not reveal a list that belongs to another browser session.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { eventsListQueryKey, useEventNavigation } from "@/api/hooks/events"
import {
  acceptBrowserSessionGeneration,
  invalidateSessionEpoch,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import type { Event } from "@/types/Event"

const generationStorageKey = "ecosystem.session.generation.v1"

const makeEvent = (id: string): Event => ({
  id,
  title: `Title ${id}`,
  created_at: "2026-01-01T00:00:00Z",
  created_by: "owner",
  ends_at: "2026-12-10T11:00:00Z",
  starts_at: "2026-12-10T10:00:00Z",
  is_active: true,
})

const publishGenerationFromAnotherTab = (nonce: string) => {
  const newValue = JSON.stringify({ nonce, hash: `hash-${nonce}` })
  window.localStorage.setItem(generationStorageKey, newValue)
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: generationStorageKey,
      newValue,
      storageArea: window.localStorage,
    })
  )
}

const makeClient = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  queryClient.setQueryData(eventsListQueryKey({ language: "en" }), {
    pages: [{ items: [makeEvent("a"), makeEvent("b"), makeEvent("c")] }],
    pageParams: [null],
  })
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { queryClient, wrapper }
}

const neighbours = { prevId: "a", prevTitle: "Title a", nextId: "c", nextTitle: "Title c" }
const noNeighbours = { prevId: null, prevTitle: null, nextId: null, nextTitle: null }

beforeEach(() => {
  window.localStorage.clear()
  rotateBrowserSession()
  window.localStorage.setItem(generationStorageKey, JSON.stringify({ nonce: "a", hash: "hash-a" }))
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  useAuthStore.setState({ user: { id: "account-a" } as UserState, loading: false })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useAuthStore.setState({ user: null, loading: true })
  window.localStorage.clear()
})

describe("useEventNavigation session handling", () => {
  it("hides the neighbours while another tab owns the session and restores them afterwards", async () => {
    const { queryClient, wrapper } = makeClient()
    const { result, unmount } = renderHook(() => useEventNavigation("b"), { wrapper })
    expect(result.current).toEqual(neighbours)

    act(() => publishGenerationFromAnotherTab("b"))
    await waitFor(() => expect(result.current).toEqual(noNeighbours))

    act(() => acceptBrowserSessionGeneration())
    await waitFor(() => expect(result.current).toEqual(neighbours))
    unmount()
    queryClient.clear()
  })

  it("starts without neighbours when the session was already replaced before mounting", () => {
    publishGenerationFromAnotherTab("b")
    const { queryClient, wrapper } = makeClient()

    const { result, unmount } = renderHook(() => useEventNavigation("b"), { wrapper })

    expect(result.current).toEqual(noNeighbours)
    unmount()
    queryClient.clear()
  })

  it("follows the query client it is rendered under", () => {
    const first = makeClient()
    const second = makeClient()
    second.queryClient.setQueryData(eventsListQueryKey({ language: "en" }), {
      pages: [{ items: [makeEvent("x"), makeEvent("b"), makeEvent("y")] }],
      pageParams: [null],
    })
    let active = first.queryClient
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={active}>{children}</QueryClientProvider>
    )
    const { result, rerender, unmount } = renderHook(() => useEventNavigation("b"), { wrapper })
    expect(result.current.prevId).toBe("a")

    active = second.queryClient
    rerender()

    expect(result.current).toEqual({
      prevId: "x",
      prevTitle: "Title x",
      nextId: "y",
      nextTitle: "Title y",
    })
    unmount()
    first.queryClient.clear()
    second.queryClient.clear()
  })

  it("picks up an event list written to the cache after it mounted", () => {
    const { queryClient, wrapper } = makeClient()
    const { result, unmount } = renderHook(() => useEventNavigation("c"), { wrapper })
    expect(result.current.nextId).toBeNull()

    act(() => {
      queryClient.setQueryData(eventsListQueryKey({ language: "en", limit: 5 }), {
        pages: [{ items: [makeEvent("c"), makeEvent("z")] }],
        pageParams: [null],
      })
    })

    expect(result.current.nextId).toBe("z")
    expect(result.current.nextTitle).toBe("Title z")
    unmount()
    queryClient.clear()
  })

  it("ignores unrelated query cache updates and re-reads only for event list writes", async () => {
    const { queryClient, wrapper } = makeClient()
    const { result, unmount } = renderHook(() => useEventNavigation("b"), { wrapper })
    expect(result.current).toEqual(neighbours)

    const getQueriesDataSpy = vi.spyOn(queryClient, "getQueriesData")
    try {
      await act(async () => {
        queryClient.setQueryData(["news", "list"], { pages: [] })
        queryClient.setQueryData(["events", "detail", "b"], makeEvent("b"))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      expect(getQueriesDataSpy).not.toHaveBeenCalled()
      expect(result.current).toEqual(neighbours)

      await act(async () => {
        queryClient.setQueryData(eventsListQueryKey({ language: "en" }), {
          pages: [{ items: [makeEvent("a"), makeEvent("b"), makeEvent("d")] }],
          pageParams: [null],
        })
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      expect(getQueriesDataSpy).toHaveBeenCalled()
      expect(result.current).toEqual({
        prevId: "a",
        prevTitle: "Title a",
        nextId: "d",
        nextTitle: "Title d",
      })
    } finally {
      getQueriesDataSpy.mockRestore()
      unmount()
      queryClient.clear()
    }
  })
})
