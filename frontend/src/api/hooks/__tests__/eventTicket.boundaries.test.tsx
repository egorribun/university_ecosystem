import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import type { PropsWithChildren } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { testUser } from "@/tests/mocks/handlers"
import {
  acceptBrowserSessionGeneration,
  getBrowserSessionGeneration,
  getSessionEpoch,
  invalidateSessionEpoch,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"

const mocks = vi.hoisted(() => ({
  getTicket: vi.fn<(options: unknown) => Promise<{ data: unknown }>>(),
}))

vi.mock("@/api/generated/sdk.gen", () => ({
  getMyEventTicketApiV1EventsEventIdTicketGet: mocks.getTicket,
}))

import {
  type EventTicket,
  eventTicketRefreshDelay,
  isMissingEventTicket,
  useEventTicketQuery,
} from "@/api/hooks/eventTicket"
import { deferred } from "@/tests/helpers/testHarness"

const EVENT_ID = "4b1f6a52-0000-4000-8000-000000000002"

const makeTicket = (overrides: Partial<EventTicket> = {}): EventTicket => ({
  event_id: EVENT_ID,
  qr_token: "ticket-token-v1",
  short_code: "7K3QP-M9XW2",
  refresh_at: "2030-01-15T10:05:00Z",
  ...overrides,
})

const setIdentity = (id: string | null) => {
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  useAuthStore.setState({
    user: id === null ? null : { ...testUser, id },
    loading: false,
  })
}

const makeHarness = () => {
  const client = new QueryClient()
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

describe("useEventTicketQuery boundary contracts", () => {
  const activeClients: QueryClient[] = []

  const trackHarness = () => {
    const harness = makeHarness()
    activeClients.push(harness.client)
    return harness
  }

  beforeEach(() => {
    mocks.getTicket.mockReset()
    localStorage.clear()
    setIdentity("attendee-a")
  })

  afterEach(() => {
    cleanup()
    for (const client of activeClients) client.clear()
    activeClients.length = 0
    focusManager.setFocused(undefined)
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    setIdentity(null)
    localStorage.clear()
  })

  it("returns the minimum refresh delay for missing or invalid refresh timestamps", () => {
    expect(eventTicketRefreshDelay(undefined, 1_000)).toBe(5_000)
    expect(eventTicketRefreshDelay("not-a-date", 1_000)).toBe(5_000)
  })

  it("identifies only 404 Axios errors as missing tickets", () => {
    const makeHttpError = (status: number) =>
      new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
        status,
        statusText: "Status",
        headers: new AxiosHeaders(),
        config: { headers: new AxiosHeaders() },
        data: {},
      })

    expect(isMissingEventTicket(makeHttpError(404))).toBe(true)
    expect(isMissingEventTicket(makeHttpError(500))).toBe(false)
    expect(isMissingEventTicket(new AxiosError("Network Error"))).toBe(false)
    expect(isMissingEventTicket({ response: { status: 404 } })).toBe(false)
  })

  it("requests tickets with no-store headers, throwOnError, and non-persistent meta", async () => {
    mocks.getTicket.mockResolvedValueOnce({ data: makeTicket() })
    const { client, wrapper } = trackHarness()

    const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: true }), {
      wrapper,
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mocks.getTicket).toHaveBeenCalledExactlyOnceWith({
      path: { event_id: EVENT_ID },
      headers: { "Cache-Control": "no-store" },
      signal: expect.any(AbortSignal),
      throwOnError: true,
    })
    expect(client.getQueryCache().getAll()[0]?.options.meta).toEqual({ persist: false })
  })

  it("rejects a ticket response for a different event", async () => {
    mocks.getTicket.mockResolvedValueOnce({
      data: makeTicket({ event_id: "4b1f6a52-0000-4000-8000-000000000099" }),
    })
    const { wrapper } = trackHarness()

    const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: true }), {
      wrapper,
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBeInstanceOf(Error)
    expect(result.current.error?.message).toBe("Invalid event ticket response")
  })

  it.each(["X7K3QP-M9XW2", "7K3QP-M9XW2X"])(
    "rejects short code %s with extra leading or trailing characters",
    async (shortCode) => {
      mocks.getTicket.mockResolvedValueOnce({ data: makeTicket({ short_code: shortCode }) })
      const { wrapper } = trackHarness()

      const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: true }), {
        wrapper,
      })

      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(result.current.error).toBeInstanceOf(Error)
      expect(result.current.error?.message).toBe("Invalid event ticket response")
    }
  )

  it("disables the query and withholds cached or manually refetched tickets when signed out", async () => {
    setIdentity(null)
    mocks.getTicket.mockResolvedValue({ data: makeTicket() })
    const { client, wrapper } = trackHarness()
    const queryKey = [
      "events",
      "ticket",
      {
        eventId: EVENT_ID,
        owner: null,
        epoch: getSessionEpoch(),
        generation: getBrowserSessionGeneration(),
      },
    ] as const
    client.setQueryData(queryKey, makeTicket())

    const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: true }), {
      wrapper,
    })

    expect(result.current.isEnabled).toBe(false)
    expect(result.current.data).toBeUndefined()
    expect(mocks.getTicket).not.toHaveBeenCalled()

    await act(async () => {
      await expect(result.current.refetch({ throwOnError: true })).rejects.toMatchObject({
        name: "AbortError",
        message: "Session changed",
      })
    })
    expect(mocks.getTicket).not.toHaveBeenCalled()
  })

  it("disables the query and withholds SSR-keyed tickets during server rendering because auth starts unconfirmed", () => {
    const { client } = trackHarness()
    const ssrQueryKey = [
      "events",
      "ticket",
      {
        eventId: EVENT_ID,
        owner: null,
        epoch: getSessionEpoch(),
        generation: getBrowserSessionGeneration(),
      },
    ] as const
    client.setQueryData(ssrQueryKey, makeTicket())

    function Probe() {
      const query = useEventTicketQuery(EVENT_ID, { enabled: true })
      return <div>{`${query.isEnabled}|${query.data?.short_code ?? "hidden"}`}</div>
    }

    const html = renderToString(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>
    )

    expect(html).toContain("false|hidden")
    expect(html).not.toContain("7K3QP-M9XW2")
    expect(mocks.getTicket).not.toHaveBeenCalled()
  })

  it("disables the query when eventId is empty", () => {
    const { wrapper } = trackHarness()

    const { result } = renderHook(() => useEventTicketQuery("", { enabled: true }), { wrapper })

    expect(result.current.isEnabled).toBe(false)
    expect(mocks.getTicket).not.toHaveBeenCalled()
  })

  it("rejects with a Session changed AbortError when the session invalidates mid-flight", async () => {
    const ticketResponse = deferred<{ data: EventTicket }>()
    mocks.getTicket.mockImplementationOnce(() => ticketResponse.promise)
    const { wrapper } = trackHarness()

    const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: false }), {
      wrapper,
    })

    let pendingRefetch!: Promise<unknown>
    act(() => {
      pendingRefetch = result.current.refetch({ throwOnError: true })
    })
    expect(mocks.getTicket).toHaveBeenCalledOnce()

    invalidateSessionEpoch()
    ticketResponse.resolve({ data: makeTicket() })

    await act(async () => {
      await expect(pendingRefetch).rejects.toMatchObject({
        name: "AbortError",
        message: "Session changed",
      })
    })
    expect(mocks.getTicket).toHaveBeenCalledOnce()
  })

  describe("automatic rollover refresh", () => {
    it("schedules rollover refresh from refresh_at plus the 1s grace window", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2030-01-15T10:00:00Z"))
      focusManager.setFocused(true)
      mocks.getTicket
        .mockResolvedValueOnce({
          data: makeTicket({
            qr_token: "ticket-window-1",
            refresh_at: "2030-01-15T10:00:10Z",
          }),
        })
        .mockResolvedValueOnce({
          data: makeTicket({
            qr_token: "ticket-window-2",
            refresh_at: "2030-01-15T10:05:00Z",
          }),
        })
      const { wrapper } = trackHarness()

      const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: true }), {
        wrapper,
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mocks.getTicket).toHaveBeenCalledTimes(1)
      expect(result.current.data?.qr_token).toBe("ticket-window-1")

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_999)
      })
      expect(mocks.getTicket).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(mocks.getTicket).toHaveBeenCalledTimes(2)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(result.current.data?.qr_token).toBe("ticket-window-2")
    })

    it("stops polling after a 404 not-registered response", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2030-01-15T10:00:00Z"))
      focusManager.setFocused(true)
      const notFound = new AxiosError("Not Found", "ERR_BAD_REQUEST", undefined, undefined, {
        status: 404,
        statusText: "Not Found",
        headers: new AxiosHeaders(),
        config: { headers: new AxiosHeaders() },
        data: { detail: "Not registered" },
      })
      mocks.getTicket.mockRejectedValue(notFound)
      const { client, wrapper } = trackHarness()

      const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: true }), {
        wrapper,
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(result.current.isError).toBe(true)
      const query = client.getQueryCache().getAll()[0]
      const refetchInterval = query?.observers[0]?.options.refetchInterval
      if (!query || typeof refetchInterval !== "function") {
        throw new Error("Expected ticket query refetchInterval callback")
      }
      expect(refetchInterval(query)).toBe(false)
      expect(mocks.getTicket).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(mocks.getTicket).toHaveBeenCalledTimes(1)
    })

    it("pauses rollover polling while the window is unfocused", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2030-01-15T10:00:00Z"))
      focusManager.setFocused(false)
      mocks.getTicket.mockResolvedValue({
        data: makeTicket({
          qr_token: "ticket-window-1",
          refresh_at: "2030-01-15T10:00:10Z",
        }),
      })
      const { wrapper } = trackHarness()

      const { result } = renderHook(() => useEventTicketQuery(EVENT_ID, { enabled: true }), {
        wrapper,
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(mocks.getTicket).toHaveBeenCalledTimes(1)
      expect(result.current.data?.qr_token).toBe("ticket-window-1")

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(mocks.getTicket).toHaveBeenCalledTimes(1)
    })
  })
})
