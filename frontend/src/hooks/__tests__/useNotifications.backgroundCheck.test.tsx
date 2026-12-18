type _MockedModuleType1 = typeof import("@/api/notifications")
type _MockedModuleType2 = typeof import("@/app/logger")
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook } from "@testing-library/react"
import { AxiosHeaders } from "axios"
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { isRateLimited } from "@/api/interceptors/rateLimit"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import { useNotifications } from "../useNotifications"

const { logWarning } = vi.hoisted(() => ({ logWarning: vi.fn() }))

// The logger keeps its other exports: the real client reports trace ids through it.
vi.mock("@/app/logger", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType2>()),
  logWarning,
}))

// Only the list is stubbed. checkSchedule stays real, so the bell's check goes
// through the generated SDK and the real axios client down to the adapter.
vi.mock("@/api/notifications", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType1>()),
  fetchNotificationsList: vi.fn(),
}))

import { fetchNotificationsList } from "@/api/notifications"

const CHECK_URL = "/notifications/check-schedule"
const START = Date.UTC(2026, 11, 16, 12, 0, 0)
const RETRY_AFTER_SECONDS = 30

const reply = (config: InternalAxiosRequestConfig, data: unknown): AxiosResponse =>
  ({
    config,
    data,
    status: 200,
    statusText: "OK",
    headers: new AxiosHeaders(),
    request: {},
  }) as AxiosResponse

const limited = (config: InternalAxiosRequestConfig) =>
  Object.assign(new Error("Too Many Requests"), {
    config,
    response: {
      status: 429,
      statusText: "Too Many Requests",
      headers: AxiosHeaders.from({ "retry-after": String(RETRY_AFTER_SECONDS) }),
      data: { detail: "slow down" },
      config,
    },
  })

describe("useNotifications — the schedule check on a 429", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.clearAllMocks()
    useAuthStore.setState({
      user: { id: "notifications-background-user" } as UserState,
      loading: false,
    })
    vi.mocked(fetchNotificationsList).mockResolvedValue({
      items: [],
      unread_count: 0,
      has_more: false,
      next_cursor: null,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("holds back only the check: the page's own requests keep going and the bell stays usable", async () => {
    const checkSentAt: number[] = []
    const otherSentAt: number[] = []
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      if (String(config.url).includes(CHECK_URL)) {
        checkSentAt.push(Date.now() - START)
        if (checkSentAt.length === 1) throw limited(config)
        return reply(config, { items: [] })
      }
      otherSentAt.push(Date.now() - START)
      return reply(config, { ok: true })
    })
    api.defaults.adapter = adapter
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

    const qc = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
        mutations: { retry: false },
      },
    })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(() => useNotifications(), { wrapper })

    // The bell mounts, asks for the check and gets its 429.
    await advance(0)
    expect(checkSentAt).toEqual([0])
    expect(isRateLimited()).toBe(false)

    // The news page asks for its data while the check is waiting: it is not held.
    await expect(api.get("/news")).resolves.toMatchObject({ status: 200 })
    await expect(
      api.get("/auth/session/signing-key", { skipRateLimitQueue: true } as never)
    ).resolves.toMatchObject({ status: 200 })
    expect(otherSentAt).toEqual([0, 0])
    expect(checkSentAt).toEqual([0])
    // The bell itself is not stuck on the check: its list loads.
    expect(result.current.isLoading).toBe(false)

    // The check is asked again once, and only after its own Retry-After.
    await advance(RETRY_AFTER_SECONDS * 1000 - 1)
    expect(checkSentAt).toEqual([0])
    await advance(1)
    expect(checkSentAt).toEqual([0, RETRY_AFTER_SECONDS * 1000])
    expect(isRateLimited()).toBe(false)
    expect(logWarning).not.toHaveBeenCalled()
    unmount()
  })
})
