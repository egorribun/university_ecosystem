import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import * as sdk from "@/api/generated/sdk.gen"
import { useEventTicketQuery } from "@/api/hooks/eventTicket"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

const EVENT_ID = "4b1f6a52-0000-4000-8000-000000000001"

const ticket = (qrToken = "ticket-window-one") => ({
  event_id: EVENT_ID,
  qr_token: qrToken,
  short_code: "7K3QP-M9XW2",
  refresh_at: "2030-01-15T10:05:00Z",
})

const setIdentity = (id: string | null) => {
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  useAuthStore.setState({ user: id === null ? null : ({ id } as UserState), loading: false })
}

const makeWrapper = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

/** The hook's own query function, to drive one request step by step. */
const ticketQueryFn = (client: QueryClient) => {
  const queryFn = client.getQueryCache().getAll()[0]?.options.queryFn
  if (typeof queryFn !== "function") throw new Error("Expected the ticket query function")
  return () => Promise.resolve(queryFn({ signal: new AbortController().signal } as never))
}

beforeEach(() => {
  localStorage.clear()
  setIdentity("attendee-a")
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  setIdentity(null)
  localStorage.clear()
})

describe("useEventTicketQuery session ownership", () => {
  it("drops a response that arrives after the session changed, and sends no new request", async () => {
    let release!: (response: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      release = resolve
    })
    const request = vi
      .spyOn(sdk, "getMyEventTicketApiV1EventsEventIdTicketGet")
      .mockImplementation(() => pending as never)
    const { client, wrapper } = makeWrapper()
    renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: false }), { wrapper })
    const run = ticketQueryFn(client)

    const inFlight = run()
    expect(request).toHaveBeenCalledOnce()
    invalidateSessionEpoch()
    release({ status: 200, data: ticket() })

    await expect(inFlight).rejects.toMatchObject({ name: "AbortError" })
    await expect(run()).rejects.toMatchObject({ name: "AbortError" })
    expect(request).toHaveBeenCalledOnce()
    client.clear()
  })

  it("drops a ticket requested for the previous account", async () => {
    let release!: (response: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      release = resolve
    })
    vi.spyOn(sdk, "getMyEventTicketApiV1EventsEventIdTicketGet").mockImplementation(
      () => pending as never
    )
    const { client, wrapper } = makeWrapper()
    renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: false }), { wrapper })

    const inFlight = ticketQueryFn(client)()
    // Same session epoch, different signed-in person.
    act(() => {
      useAuthStore.setState({ user: { id: "attendee-b" } as UserState, loading: false })
    })
    release({ status: 200, data: ticket() })

    await expect(inFlight).rejects.toMatchObject({ name: "AbortError" })
    client.clear()
  })

  it("withholds a shown ticket once its session is invalidated", async () => {
    vi.spyOn(sdk, "getMyEventTicketApiV1EventsEventIdTicketGet")
      .mockResolvedValueOnce({ status: 200, data: ticket() } as never)
      .mockImplementation(() => new Promise(() => undefined) as never)
    const { client, wrapper } = makeWrapper()
    const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: true }), {
      wrapper,
    })
    await waitFor(() => expect(result.current.data?.qr_token).toBe("ticket-window-one"))
    const queryKey = client.getQueryCache().getAll()[0]!.queryKey

    act(() => {
      invalidateSessionEpoch()
      client.setQueryData(queryKey, ticket("stale-session-token"))
    })

    await waitFor(() => expect(result.current.data).toBeUndefined())
    client.clear()
  })

  it("never requests a ticket during server rendering", () => {
    const request = vi.spyOn(sdk, "getMyEventTicketApiV1EventsEventIdTicketGet")
    const { client } = makeWrapper()
    function Probe() {
      const query = useEventTicketQuery(EVENT_ID, { enabled: true })
      return <div>{query.data?.short_code ?? "pending"}</div>
    }
    vi.stubGlobal("window", undefined)
    try {
      expect(
        renderToString(
          <QueryClientProvider client={client}>
            <Probe />
          </QueryClientProvider>
        )
      ).toContain("pending")
      expect(request).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      client.clear()
    }
  })
})
