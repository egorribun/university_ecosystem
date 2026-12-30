import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook } from "@testing-library/react"
import { Profiler, type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { deferred } from "@/tests/helpers/testHarness"

const api = vi.hoisted(() => ({
  checkSchedule: vi.fn(),
  clearNotifications: vi.fn<() => Promise<void>>(),
  fetchNotificationsList: vi.fn(),
  markAllNotificationsRead: vi.fn<() => Promise<void>>(),
  markNotificationRead: vi.fn<(notificationId: string) => Promise<void>>(),
}))

vi.mock("@/api/notifications", () => api)
vi.mock("@/app/logger", () => ({ logWarning: vi.fn() }))

import { useNotifications } from "../useNotifications"

const clients: QueryClient[] = []
let commits = 0

// Counts what React commits for the hook, so a state update that changes nothing shows up.
function renderCounted() {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, refetchOnWindowFocus: false } },
  })
  clients.push(client)
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>
      <Profiler id="notifications" onRender={() => (commits += 1)}>
        {children}
      </Profiler>
    </QueryClientProvider>
  )
  return renderHook(() => useNotifications(), { wrapper })
}

// The clock is fake: moving it runs the mocked requests and every update they schedule.
async function renderSettled() {
  const view = renderCounted()
  await act(() => vi.advanceTimersByTimeAsync(20))
  expect(view.result.current.isLoading).toBe(false)
  return view
}

const confirmUser = (id: string | null) =>
  useAuthStore.setState({
    user:
      id === null
        ? null
        : { id, email: `${id}@campus.example.invalid`, is_active: true, role: "student" },
    loading: false,
  })

beforeEach(() => {
  vi.useFakeTimers()
  commits = 0
  localStorage.clear()
  acceptBrowserSessionGeneration()
  vi.resetAllMocks()
  confirmUser("notif-user-a")
  api.checkSchedule.mockResolvedValue({ data: { items: [] } })
  api.fetchNotificationsList.mockResolvedValue({
    items: [],
    unread_count: 0,
    has_more: false,
    next_cursor: null,
  })
})

afterEach(() => {
  cleanup()
  for (const client of clients.splice(0)) client.clear()
  notifyManager.setScheduler((callback) => setTimeout(callback, 0))
  confirmUser(null)
  vi.useRealTimers()
})

describe("useNotifications renders", () => {
  it("renders once for a visitor: there are no failures to drop on mount", () => {
    confirmUser(null)

    renderCounted()

    expect(commits).toBe(1)
  })

  it("does not render again to clear a failure that an attempt never had", async () => {
    api.markNotificationRead.mockReturnValue(deferred<void>().promise)
    const { result } = await renderSettled()
    // Hold the query library's own updates back: only the hook's state is measured.
    notifyManager.setScheduler(() => {})
    const before = commits

    act(() => {
      void result.current.markRead("n-1")
    })

    expect(commits).toBe(before)
  })

  it("does not render again after a success that had no failure to remove", async () => {
    api.markAllNotificationsRead.mockResolvedValue(undefined)
    const { result } = await renderSettled()
    notifyManager.setScheduler(() => {})
    const before = commits

    await act(async () => {
      void result.current.markAll()
      await vi.advanceTimersByTimeAsync(20)
    })

    expect(api.markAllNotificationsRead).toHaveBeenCalledOnce()
    // The action has succeeded, so an unchanged count is not one that is still to come.
    expect(clients[0]?.getMutationCache().getAll()[0]?.state.status).toBe("success")
    expect(commits).toBe(before)
  })

  it("does not render again after a markRead success that had no failure to remove", async () => {
    api.markNotificationRead.mockResolvedValue(undefined)
    const { result } = await renderSettled()
    notifyManager.setScheduler(() => {})
    const before = commits

    await act(async () => {
      void result.current.markRead("n-1")
      await vi.advanceTimersByTimeAsync(20)
    })

    expect(api.markNotificationRead).toHaveBeenCalledOnce()
    expect(clients[0]?.getMutationCache().getAll()[0]?.state.status).toBe("success")
    expect(commits).toBe(before)
  })
})
