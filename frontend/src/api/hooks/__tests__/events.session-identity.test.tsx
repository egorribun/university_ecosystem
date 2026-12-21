import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { http, HttpResponse } from "msw"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import "@/api/client"
import { useEventsListQuery, useMyEventsPageQuery } from "@/api/hooks/events"
import {
  acceptBrowserSessionGeneration,
  invalidateSessionEpoch,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { server } from "@/tests/mocks/server"
import type { UserState } from "@/types/Auth"
import type { Event } from "@/types/Event"

const generationStorageKey = "ecosystem.session.generation.v1"
const myPageParams = { language: "en", sort: "newest_desc", cursor: null } as const

const accountAEvent: Event = {
  id: "event-a",
  title: "Event of account A",
  created_at: "2026-01-01T00:00:00Z",
  created_by: "owner",
  ends_at: "2026-12-10T11:00:00Z",
  starts_at: "2026-12-10T10:00:00Z",
  is_active: true,
  is_registered: true,
  participant_count: 4,
  my_qr_token: "qr-token-of-account-a",
}

const firstPage = () => ({
  items: [accountAEvent],
  total: null,
  limit: 12,
  cursor: null,
  next_cursor: null,
  has_more: false,
})

// Another tab changes the origin-wide session: it writes the marker and the
// browser delivers a real storage event to this tab.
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

const makeWrapper = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

beforeEach(() => {
  window.localStorage.clear()
  rotateBrowserSession()
  window.localStorage.setItem(generationStorageKey, JSON.stringify({ nonce: "a", hash: "hash-a" }))
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  useAuthStore.setState({ user: { id: "account-a" } as UserState, loading: false })
  server.use(
    http.get("*/events", () => HttpResponse.json(firstPage())),
    http.get("*/events/my/page", () => HttpResponse.json(firstPage()))
  )
})

afterEach(() => {
  cleanup()
  useAuthStore.setState({ user: null, loading: true })
  window.localStorage.clear()
})

describe("events list hooks follow the browser session identity", () => {
  it("shows the all-events list again once this tab re-confirms the same account", async () => {
    const { client, wrapper } = makeWrapper()
    const { result, rerender } = renderHook(
      () => useEventsListQuery({ language: "en", is_active: true }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.events).toEqual([accountAEvent]))

    act(() => publishGenerationFromAnotherTab("b"))
    await waitFor(() => expect(result.current.events).toEqual([]))

    // The new session is unconfirmed: unrelated renders must not reveal the list.
    rerender()
    expect(result.current.events).toEqual([])

    // No rerender is requested by the test: the confirmation itself must update the hook.
    act(() => acceptBrowserSessionGeneration())
    await waitFor(() => expect(result.current.events).toEqual([accountAEvent]))
    client.clear()
  })

  it("hides the all-events list as soon as another tab changes the session", async () => {
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useEventsListQuery({ language: "en", is_active: true }), {
      wrapper,
    })
    await waitFor(() => expect(result.current.events).toEqual([accountAEvent]))

    // No rerender is requested by the test: the hook must observe the event itself.
    act(() => publishGenerationFromAnotherTab("b"))
    await waitFor(() => expect(result.current.events).toEqual([]))
    expect(result.current.data).toEqual({ pages: [], pageParams: [] })
    client.clear()
  })

  it("hides My Events when another tab changes the session and restores them once this tab confirms the same account", async () => {
    const { client, wrapper } = makeWrapper()
    const { result, rerender } = renderHook(() => useMyEventsPageQuery(myPageParams), { wrapper })
    await waitFor(() =>
      expect(result.current.data?.items[0]?.my_qr_token).toBe(accountAEvent.my_qr_token)
    )

    act(() => publishGenerationFromAnotherTab("b"))
    await waitFor(() => expect(result.current.data).toBeUndefined())

    rerender()
    expect(result.current.data).toBeUndefined()

    act(() => acceptBrowserSessionGeneration())
    await waitFor(() => expect(result.current.data?.items).toEqual([accountAEvent]))
    client.clear()
  })

  it("does not render again for storage events that leave the session identity unchanged", async () => {
    const { client, wrapper } = makeWrapper()
    let renders = 0
    const { result } = renderHook(
      () => {
        renders += 1
        return useEventsListQuery({ language: "en", is_active: true })
      },
      { wrapper }
    )
    await waitFor(() => expect(result.current.events).toEqual([accountAEvent]))
    await act(async () => {
      await Promise.resolve()
    })
    const settled = renders

    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "unrelated-key", newValue: "x" }))
      // Same marker, same binding: the snapshot string is unchanged.
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: generationStorageKey,
          newValue: window.localStorage.getItem(generationStorageKey),
          storageArea: window.localStorage,
        })
      )
      await Promise.resolve()
    })
    expect(renders).toBe(settled)
    client.clear()
  })
})
