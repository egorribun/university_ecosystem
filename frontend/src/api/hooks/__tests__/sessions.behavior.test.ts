import { QueryClient, dehydrate } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
}))

vi.mock("@/api/client", () => ({
  default: apiMock,
}))

import { invalidateSessions, sessionsQueryKey, sessionsQueryOptions } from "@/api/hooks/sessions"
import { persistOptions } from "@/app/queryClient"
import type { ActiveSession } from "@/types/Session"

const sampleSession: ActiveSession = {
  id: "session-sensitive-1",
  user_id: "user-a",
  jti: "jti-sensitive-1",
  created_at: "2026-05-08T11:00:00.000Z",
  expires_at: "2026-05-15T11:00:00.000Z",
  revoked_at: null,
  ip_address: "198.51.100.42",
  user_agent: "Mozilla/5.0 (Sensitive UA)",
  last_seen_at: "2026-05-08T12:00:00.000Z",
  is_current: true,
}

describe("sessions query persistence & cache isolation behavior", () => {
  const clients: QueryClient[] = []

  afterEach(() => {
    for (const client of clients.splice(0)) {
      client.clear()
    }
    vi.clearAllMocks()
  })

  it("excludes active sessions from IndexedDB dehydration because session metadata must not persist", async () => {
    const client = new QueryClient()
    clients.push(client)
    apiMock.get.mockResolvedValueOnce({ data: [sampleSession] })

    await client.fetchQuery(sessionsQueryOptions("user-a"))

    expect(client.getQueryData(sessionsQueryKey("user-a"))).toEqual([sampleSession])
    const dehydrated = dehydrate(client, persistOptions.dehydrateOptions)
    expect(dehydrated.queries).toEqual([])
  })

  it("computes exponential retry backoff capped at 10 seconds", () => {
    const { retryDelay } = sessionsQueryOptions("user-a")

    expect(retryDelay(0)).toBe(1_000)
    expect(retryDelay(1)).toBe(2_000)
    expect(retryDelay(2)).toBe(4_000)
    expect(retryDelay(3)).toBe(8_000)
    expect(retryDelay(4)).toBe(10_000)
  })

  it("invalidates only the target user's sessions cache without staling another account", async () => {
    const client = new QueryClient()
    clients.push(client)
    apiMock.get
      .mockResolvedValueOnce({ data: [sampleSession] })
      .mockResolvedValueOnce({ data: [{ ...sampleSession, id: "session-b", user_id: "user-b" }] })

    await client.fetchQuery(sessionsQueryOptions("user-a"))
    await client.fetchQuery(sessionsQueryOptions("user-b"))

    const queryA = client.getQueryCache().find({ queryKey: sessionsQueryKey("user-a") })
    const queryB = client.getQueryCache().find({ queryKey: sessionsQueryKey("user-b") })
    expect(queryA?.isStaleByTime(30_000)).toBe(false)
    expect(queryB?.isStaleByTime(30_000)).toBe(false)

    await invalidateSessions(client, "user-a")

    expect(queryA?.state.isInvalidated).toBe(true)
    expect(queryB?.state.isInvalidated).toBe(false)
  })
})
