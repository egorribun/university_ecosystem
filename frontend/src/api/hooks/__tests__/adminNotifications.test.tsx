/**
 * @fileoverview Tests for adminNotifications.ts API hook exports.
 *
 * Coverage:
 *   - adminDeadLetterQueueQueryKey: static cache key
 *   - adminDeadLetterQueueQueryOptions(): staleTime, gcTime, queryFn shape,
 *     signal forwarding to fetchDeadLetterQueue
 *   - useQuery over adminDeadLetterQueueQueryOptions(): success, loading, error states
 */
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// ── Mock the fetchDeadLetterQueue helper ────────────────────────────────────
const fetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/api/notifications", () => ({
  fetchDeadLetterQueue: fetchMock,
}))

import {
  ADMIN_DEAD_LETTER_PAGE_SIZE,
  adminDeadLetterQueueQueryKey,
  adminDeadLetterQueueQueryOptions,
} from "@/api/hooks/adminNotifications"

// ── Helpers ─────────────────────────────────────────────────────────────────
const makeWrapper = (queryClient: QueryClient) => {
  const Wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return Wrapper
}

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })

const DEAD_LETTER_STUB = {
  items: [
    {
      id: "dl-1",
      notification_id: "n-1",
      error: "delivery_failed",
      created_at: "2026-06-28T10:00:00Z",
    },
  ],
  total: 1,
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ── adminDeadLetterQueueQueryKey ────────────────────────────────────────────
describe("adminDeadLetterQueueQueryKey", () => {
  it("is the static tuple ['admin', 'notifications', 'dead-letter']", () => {
    expect(adminDeadLetterQueueQueryKey).toEqual(["admin", "notifications", "dead-letter"])
  })

  it("matches adminDeadLetterQueueQueryOptions().queryKey reference identity", () => {
    expect(adminDeadLetterQueueQueryOptions().queryKey).toBe(adminDeadLetterQueueQueryKey)
  })
})

// ── adminDeadLetterQueueQueryOptions ────────────────────────────────────────
describe("adminDeadLetterQueueQueryOptions", () => {
  it("staleTime is 30_000 (30 seconds)", () => {
    expect(adminDeadLetterQueueQueryOptions().staleTime).toBe(30_000)
  })

  it("gcTime is 5 * 60_000 (5 minutes)", () => {
    expect(adminDeadLetterQueueQueryOptions().gcTime).toBe(5 * 60_000)
  })

  it("shares the unparameterised key with the first page of the default size", () => {
    const firstPage = { offset: 0, limit: ADMIN_DEAD_LETTER_PAGE_SIZE }

    expect(adminDeadLetterQueueQueryOptions(firstPage).queryKey).toBe(adminDeadLetterQueueQueryKey)
  })

  it.each([
    ["a later page", { offset: ADMIN_DEAD_LETTER_PAGE_SIZE, limit: ADMIN_DEAD_LETTER_PAGE_SIZE }],
    ["a first page of another size", { offset: 0, limit: ADMIN_DEAD_LETTER_PAGE_SIZE + 5 }],
  ])("keeps %s under a key of its own", (_label, page) => {
    expect(adminDeadLetterQueueQueryOptions(page).queryKey).toEqual([
      ...adminDeadLetterQueueQueryKey,
      page,
    ])
  })

  it("queryFn is callable", () => {
    expect(typeof adminDeadLetterQueueQueryOptions().queryFn).toBe("function")
  })
})

// ── adminDeadLetterQueueQueryOptions through useQuery ─────────────────────
describe("adminDeadLetterQueueQueryOptions in useQuery", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = createQueryClient()
  })

  it("fetches dead-letter queue data and returns on success", async () => {
    fetchMock.mockResolvedValueOnce(DEAD_LETTER_STUB)

    const { result } = renderHook(() => useQuery(adminDeadLetterQueueQueryOptions()), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current.isLoading).toBe(true)

    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(result.current.data).toEqual(DEAD_LETTER_STUB)
  })

  it("forwards signal to fetchDeadLetterQueue", async () => {
    fetchMock.mockResolvedValueOnce(DEAD_LETTER_STUB)

    const { result } = renderHook(() => useQuery(adminDeadLetterQueueQueryOptions()), {
      wrapper: makeWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    // fetchDeadLetterQueue(undefined, signal) — first arg undefined, second is AbortSignal
    expect(fetchMock).toHaveBeenCalledWith(undefined, expect.any(AbortSignal))
  })

  it("enters error state when fetchDeadLetterQueue fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("500 Internal Server Error"))

    const { result } = renderHook(() => useQuery(adminDeadLetterQueueQueryOptions()), {
      wrapper: makeWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))

    expect(result.current.error?.message).toBe("500 Internal Server Error")
  })

  it("respects the enabled option", async () => {
    const { result } = renderHook(
      () => useQuery({ ...adminDeadLetterQueueQueryOptions(), enabled: false }),
      {
        wrapper: makeWrapper(queryClient),
      }
    )

    expect(result.current.fetchStatus).toBe("idle")
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
