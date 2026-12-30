import {
  MutationCache,
  QueryClient,
  QueryClientProvider,
  onlineManager,
  useQuery,
} from "@tanstack/react-query"
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react"
import { Activity, useLayoutEffect, type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { NotificationEntry, NotificationsListResult } from "@/api/notifications"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

type ScheduleCheckPayload = { data?: { items?: NotificationEntry[] } } | undefined

const api = vi.hoisted(() => ({
  checkSchedule: vi.fn<() => Promise<ScheduleCheckPayload>>(),
  clearNotifications: vi.fn<() => Promise<void>>(),
  fetchNotificationsList:
    vi.fn<(params?: { cursor?: string | null }) => Promise<NotificationsListResult>>(),
  markAllNotificationsRead: vi.fn<() => Promise<void>>(),
  markNotificationRead: vi.fn<(notificationId: string) => Promise<void>>(),
}))

const logWarning = vi.hoisted(() => vi.fn<(...args: unknown[]) => void>())

vi.mock("@/api/notifications", () => api)
vi.mock("@/app/logger", () => ({ logWarning }))

import {
  NOTIFICATIONS_QUERY_KEY,
  SCHEDULE_CHECK_FRESH_MS,
  useNotifications,
  type NotificationMutationFailure,
} from "../useNotifications"
import { deferred } from "@/tests/helpers/testHarness"

const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState")
const activeClients: QueryClient[] = []

function makeUser(id: string): User {
  return {
    id,
    email: `${id}@campus.example.invalid`,
    is_active: true,
    role: "student",
  }
}

function setConfirmedUser(id: string | null, loading = false): void {
  useAuthStore.setState({
    user: id === null ? null : makeUser(id),
    loading,
  })
}

function makeEntry(id: string, over: Partial<NotificationEntry> = {}): NotificationEntry {
  return {
    id,
    title: `Notification ${id}`,
    body: null,
    title_en: null,
    body_en: null,
    type: null,
    url: `/notifications/${id}`,
    created_at: "2026-01-01T00:00:00Z",
    read: false,
    read_at: null,
    ...over,
  }
}

function makeListResult(
  items: NotificationEntry[],
  over: Partial<NotificationsListResult> = {}
): NotificationsListResult {
  return {
    items,
    unread_count: items.filter((item) => !item.read).length,
    has_more: false,
    next_cursor: null,
    ...over,
  }
}

function createQueryClient(mutationCache?: MutationCache): QueryClient {
  const client = new QueryClient({
    mutationCache,
    defaultOptions: {
      queries: {
        gcTime: Infinity,
        refetchOnWindowFocus: false,
      },
    },
  })
  activeClients.push(client)
  return client
}

function createWrapper(client: QueryClient) {
  return function QueryWrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function installServiceWorker(): EventTarget {
  const serviceWorker = new EventTarget()
  const stubbedNavigator = Object.create(navigator, {
    serviceWorker: { value: serviceWorker, configurable: true },
  })
  vi.stubGlobal("navigator", stubbedNavigator)
  return serviceWorker
}

function installBroadcastChannel() {
  const channels = new Map<string, Set<FakeBroadcastChannel>>()
  const posted: Array<{ name: string; data: unknown }> = []

  class FakeBroadcastChannel {
    readonly name: string
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null
    private readonly listeners = new Set<EventListenerOrEventListenerObject>()
    private closed = false

    constructor(name: string) {
      this.name = name
      let group = channels.get(name)
      if (!group) {
        group = new Set()
        channels.set(name, group)
      }
      group.add(this)
    }

    postMessage(data: unknown): void {
      if (this.closed) return
      posted.push({ name: this.name, data })
      const group = channels.get(this.name)
      if (!group) return
      for (const peer of group) {
        if (peer === this || peer.closed) continue
        const event = new MessageEvent("message", { data })
        peer.onmessage?.(event)
        for (const listener of peer.listeners) {
          if (typeof listener === "function") {
            listener(event)
          } else {
            listener.handleEvent(event)
          }
        }
      }
    }

    addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
      if (type !== "message" || listener === null) return
      this.listeners.add(listener)
    }

    removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
      if (type !== "message" || listener === null) return
      this.listeners.delete(listener)
    }

    close(): void {
      this.closed = true
      channels.get(this.name)?.delete(this)
    }
  }

  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel)
  return {
    posted,
    openCount: (name: string) => channels.get(name)?.size ?? 0,
  }
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  })
  window.dispatchEvent(new Event("visibilitychange"))
}

function restoreDocumentVisibility(): void {
  if (originalVisibilityDescriptor) {
    Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor)
  } else {
    Reflect.deleteProperty(document, "visibilityState")
  }
  window.dispatchEvent(new Event("visibilitychange"))
}

async function captureRejection(action: () => Promise<unknown>): Promise<Error> {
  let caught: unknown
  try {
    await action()
  } catch (error) {
    caught = error
  }
  if (!(caught instanceof Error)) {
    throw new Error(`Expected rejection with Error, received ${String(caught)}`)
  }
  return caught
}

async function actAndCaptureRejection(action: () => Promise<unknown>): Promise<Error> {
  const holder: { error?: Error } = {}
  await act(async () => {
    holder.error = await captureRejection(action)
  })
  if (!holder.error) {
    throw new Error("Expected rejection inside act")
  }
  return holder.error
}

beforeEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
  onlineManager.setOnline(true)
  vi.resetAllMocks()
  setConfirmedUser("notif-user-a")
  api.checkSchedule.mockResolvedValue({ data: { items: [] } })
  api.fetchNotificationsList.mockResolvedValue(makeListResult([makeEntry("1")]))
  api.markNotificationRead.mockResolvedValue(undefined)
  api.markAllNotificationsRead.mockResolvedValue(undefined)
  api.clearNotifications.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  onlineManager.setOnline(true)
  restoreDocumentVisibility()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  setConfirmedUser(null)
})

describe("useNotifications — schedule check freshness, ownership, and malformed replies", () => {
  it("reuses a shared schedule check at 59999ms and requests again at exactly 60000ms", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const startMs = 1_700_000_000_000
    vi.setSystemTime(startMs)

    const client = createQueryClient()
    const wrapper = createWrapper(client)

    const first = renderHook(() => useNotifications(), { wrapper })
    await waitFor(() => expect(first.result.current.isLoading).toBe(false))
    expect(api.checkSchedule).toHaveBeenCalledTimes(1)
    first.unmount()

    vi.setSystemTime(startMs + SCHEDULE_CHECK_FRESH_MS - 1)
    const withinWindow = renderHook(() => useNotifications(), { wrapper })
    await waitFor(() => expect(withinWindow.result.current.isLoading).toBe(false))
    expect(api.checkSchedule).toHaveBeenCalledTimes(1)
    withinWindow.unmount()

    vi.setSystemTime(startMs + SCHEDULE_CHECK_FRESH_MS)
    const atBoundary = renderHook(() => useNotifications(), { wrapper })
    await waitFor(() => expect(atBoundary.result.current.isLoading).toBe(false))
    await waitFor(() => expect(api.checkSchedule).toHaveBeenCalledTimes(2))
    atBoundary.unmount()
  })

  it("binds an unconfirmed mount schedule check to the first confirmed account and re-checks for a different account", async () => {
    setConfirmedUser(null, true)
    const client = createQueryClient()
    const wrapper = createWrapper(client)

    const { result } = renderHook(() => useNotifications(), { wrapper })
    await waitFor(() => expect(api.checkSchedule).toHaveBeenCalledTimes(1))

    act(() => {
      setConfirmedUser("notif-user-a")
    })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(api.checkSchedule).toHaveBeenCalledTimes(1)

    act(() => {
      setConfirmedUser("notif-user-b")
    })
    await waitFor(() => expect(api.checkSchedule).toHaveBeenCalledTimes(2))
  })

  it.each<{ label: string; payload: ScheduleCheckPayload }>([
    { label: "undefined reply", payload: undefined },
    { label: "missing data payload", payload: { data: undefined } },
    { label: "missing items array", payload: { data: {} } },
  ])(
    "ignores a schedule check with $label without warning or refetching the loaded list",
    async ({ payload }) => {
      const checkGate = deferred<ScheduleCheckPayload>()
      api.checkSchedule.mockImplementationOnce(() => checkGate.promise)
      const client = createQueryClient()

      const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)

      await act(async () => {
        checkGate.resolve(payload)
        await checkGate.promise
      })

      expect(logWarning).not.toHaveBeenCalled()
      expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)
      expect(client.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)
    }
  )

  it("invalidates only the notifications list query when a schedule check discovers a new reminder", async () => {
    const checkGate = deferred<ScheduleCheckPayload>()
    api.checkSchedule.mockImplementationOnce(() => checkGate.promise)
    api.fetchNotificationsList
      .mockResolvedValueOnce(makeListResult([makeEntry("1")]))
      .mockResolvedValue(makeListResult([makeEntry("reminder-new"), makeEntry("1")]))

    const siblingFetch = vi.fn<() => Promise<string>>().mockResolvedValue("sibling-ok")
    const client = createQueryClient()
    const wrapper = createWrapper(client)

    const sibling = renderHook(
      () =>
        useQuery({
          queryKey: ["notifications", "other"],
          queryFn: siblingFetch,
        }),
      { wrapper }
    )
    const hook = renderHook(() => useNotifications(), { wrapper })

    await waitFor(() => expect(sibling.result.current.isSuccess).toBe(true))
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
    expect(siblingFetch).toHaveBeenCalledTimes(1)
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)

    act(() => {
      checkGate.resolve({ data: { items: [makeEntry("reminder-new")] } })
    })

    await waitFor(() => expect(api.fetchNotificationsList).toHaveBeenCalledTimes(2))
    expect(siblingFetch).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(["notifications", "other"])?.isInvalidated).toBe(false)
  })
})

describe("useNotifications — list paging, empty pages, and background polling", () => {
  it("reports hasMore as false while the initial list is pending and when cached pages are empty", async () => {
    const initialListGate = deferred<NotificationsListResult>()
    api.fetchNotificationsList.mockImplementationOnce(() => initialListGate.promise)
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    expect(result.current.isLoading).toBe(true)
    expect(result.current.hasMore).toBe(false)

    await act(async () => {
      initialListGate.resolve(
        makeListResult([makeEntry("1")], { has_more: true, next_cursor: "cursor-next" })
      )
      await initialListGate.promise
    })
    await waitFor(() => expect(result.current.hasMore).toBe(true))

    act(() => {
      client.setQueryData(NOTIFICATIONS_QUERY_KEY, { pages: [], pageParams: [] })
    })

    await waitFor(() => expect(result.current.data).toEqual([]))
    expect(result.current.unreadCount).toBe(0)
    expect(result.current.hasMore).toBe(false)
    expect(result.current.nextCursor).toBeNull()
  })

  it("does not request a next page when hasMore is false despite a cursor or when fetchMore receives an empty cursor", async () => {
    api.fetchNotificationsList.mockResolvedValueOnce(
      makeListResult([makeEntry("1")], { has_more: false, next_cursor: "cursor-ignored" })
    )
    const clientA = createQueryClient()
    const first = renderHook(() => useNotifications(), { wrapper: createWrapper(clientA) })
    await waitFor(() => expect(first.result.current.isLoading).toBe(false))

    await act(async () => {
      await first.result.current.fetchMore("cursor-ignored")
    })
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)
    first.unmount()

    api.fetchNotificationsList.mockClear()
    api.fetchNotificationsList.mockResolvedValue(
      makeListResult([makeEntry("1")], { has_more: true, next_cursor: "cursor-page-2" })
    )
    const clientB = createQueryClient()
    const second = renderHook(() => useNotifications(), { wrapper: createWrapper(clientB) })
    await waitFor(() => expect(second.result.current.isLoading).toBe(false))
    expect(second.result.current.hasMore).toBe(true)

    await act(async () => {
      await second.result.current.fetchMore(undefined)
      await second.result.current.fetchMore(null)
      await second.result.current.fetchMore("")
    })
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)
  })

  it("pauses 60-second polling while the document is hidden and resumes when visible", async () => {
    vi.useFakeTimers()
    setDocumentVisibility("visible")
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(result.current.isLoading).toBe(false)
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)

    setDocumentVisibility("hidden")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)

    setDocumentVisibility("visible")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(api.fetchNotificationsList.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

describe("useNotifications — service worker push messages and client swaps", () => {
  it("ignores non-object function payloads and non-push message types even with a matching recipient", async () => {
    const sw = installServiceWorker()
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)

    const callablePayload = Object.assign(() => undefined, {
      type: "PUSH_NOTIFICATION",
      notificationId: "live-fn-1",
      recipientUserId: "notif-user-a",
    })

    act(() => {
      sw.dispatchEvent(new MessageEvent("message", { data: callablePayload }))
      sw.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "OTHER_EVENT",
            notificationId: "live-other-1",
            recipientUserId: "notif-user-a",
          },
        })
      )
      sw.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "PUSH_NOTIFICATION",
            notificationId: "live-empty-recipient",
            recipientUserId: "",
          },
        })
      )
    })

    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)
  })

  it("ignores a push that names no recipient while nobody is signed in", async () => {
    const sw = installServiceWorker()
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    act(() => {
      setConfirmedUser(null)
    })
    client.setQueryData(NOTIFICATIONS_QUERY_KEY, {
      pages: [{ items: [makeEntry("1")], unread: 1, hasMore: false, nextCursor: null }],
      pageParams: [undefined],
    })
    expect(client.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)

    act(() => {
      for (const [notificationId, recipientUserId] of [
        ["live-no-recipient-null", null],
        ["live-no-recipient-number", 0],
        ["live-no-recipient-object", {}],
      ] as const) {
        sw.dispatchEvent(
          new MessageEvent("message", {
            data: { type: "PUSH_NOTIFICATION", notificationId, recipientUserId },
          })
        )
      }
    })

    expect(client.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)
  })

  it("retains earlier notification ids across distinct live pushes and invalidates only the list query", async () => {
    const sw = installServiceWorker()
    const siblingFetch = vi.fn<() => Promise<string>>().mockResolvedValue("sibling-ok")
    const client = createQueryClient()
    const wrapper = createWrapper(client)

    const sibling = renderHook(
      () =>
        useQuery({
          queryKey: ["notifications", "other"],
          queryFn: siblingFetch,
        }),
      { wrapper }
    )
    const hook = renderHook(() => useNotifications(), { wrapper })
    await waitFor(() => expect(sibling.result.current.isSuccess).toBe(true))
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)

    const dispatchPush = (notificationId: string) => {
      act(() => {
        sw.dispatchEvent(
          new MessageEvent("message", {
            data: {
              type: "PUSH_NOTIFICATION",
              notificationId,
              recipientUserId: "notif-user-a",
            },
          })
        )
      })
    }

    dispatchPush("live-a")
    await waitFor(() => expect(api.fetchNotificationsList).toHaveBeenCalledTimes(2))
    expect(siblingFetch).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(["notifications", "other"])?.isInvalidated).toBe(false)

    dispatchPush("live-b")
    await waitFor(() => expect(api.fetchNotificationsList).toHaveBeenCalledTimes(3))

    dispatchPush("live-a")
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(3)
  })

  it("clears seen live notification ids when the confirmed identity changes and returns", async () => {
    const sw = installServiceWorker()
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)

    const sendSameId = () => {
      act(() => {
        sw.dispatchEvent(
          new MessageEvent("message", {
            data: {
              type: "PUSH_NOTIFICATION",
              notificationId: "live-repeat-after-switch",
              recipientUserId: "notif-user-a",
            },
          })
        )
      })
    }

    sendSameId()
    await waitFor(() => expect(api.fetchNotificationsList).toHaveBeenCalledTimes(2))

    act(() => {
      setConfirmedUser("notif-user-b")
    })
    act(() => {
      setConfirmedUser("notif-user-a")
    })
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(2)

    sendSameId()
    await waitFor(() => expect(api.fetchNotificationsList).toHaveBeenCalledTimes(3))
  })

  it("invalidates the replacement QueryClient after provider swap for both push messages and mutations", async () => {
    const sw = installServiceWorker()
    const clientOne = createQueryClient()
    const clientTwo = createQueryClient()
    clientTwo.setQueryData(NOTIFICATIONS_QUERY_KEY, {
      pages: [
        {
          items: [makeEntry("1")],
          unread: 1,
          hasMore: false,
          nextCursor: null,
        },
      ],
      pageParams: [undefined],
    })

    let activeClient = clientOne
    const DynamicWrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={activeClient}>{children}</QueryClientProvider>
    )

    const { result, rerender } = renderHook(() => useNotifications(), { wrapper: DynamicWrapper })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    activeClient = clientTwo
    rerender()

    expect(clientTwo.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)
    act(() => {
      sw.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "PUSH_NOTIFICATION",
            notificationId: "live-client-two",
            recipientUserId: "notif-user-a",
          },
        })
      )
    })
    await waitFor(() =>
      expect(clientTwo.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(true)
    )

    clientTwo.setQueryData(NOTIFICATIONS_QUERY_KEY, {
      pages: [
        {
          items: [makeEntry("1")],
          unread: 1,
          hasMore: false,
          nextCursor: null,
        },
      ],
      pageParams: [undefined],
    })
    expect(clientTwo.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)

    await act(async () => {
      await result.current.markRead("1")
    })
    await waitFor(() =>
      expect(clientTwo.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(true)
    )
  })
})

describe("useNotifications — identity transitions, commit isolation, and effect cleanup", () => {
  it("hides stale mutation failures on the very commit when switching accounts or bumping revision before effects run", async () => {
    api.markNotificationRead.mockRejectedValue(new Error("read failed"))
    const client = createQueryClient()
    const observedCommits: Array<{
      userId: string | null
      failureCount: number
      failures: NotificationMutationFailure[]
    }> = []
    let latestHook!: ReturnType<typeof useNotifications>

    function CommitProbe() {
      const hook = useNotifications()
      const userId = useAuthStore((state) => state.user?.id ?? null)
      useLayoutEffect(() => {
        latestHook = hook
        observedCommits.push({
          userId,
          failureCount: hook.mutationFailures.length,
          failures: hook.mutationFailures,
        })
      })
      return <output>{hook.mutationFailures.length}</output>
    }

    render(
      <QueryClientProvider client={client}>
        <CommitProbe />
      </QueryClientProvider>
    )
    await waitFor(() => expect(latestHook.isLoading).toBe(false))

    await act(async () => {
      await latestHook.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(latestHook.mutationFailures).toHaveLength(1))

    observedCommits.length = 0
    act(() => {
      setConfirmedUser("notif-user-b")
    })
    expect(observedCommits[0]?.userId).toBe("notif-user-b")
    expect(observedCommits[0]?.failureCount).toBe(0)

    await act(async () => {
      await latestHook.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(latestHook.mutationFailures).toHaveLength(1))

    observedCommits.length = 0
    act(() => {
      setConfirmedUser("notif-user-a")
      setConfirmedUser("notif-user-b")
    })
    expect(observedCommits[0]?.userId).toBe("notif-user-b")
    expect(observedCommits[0]?.failureCount).toBe(0)
  })

  it("retains the current account's failure when effects remount via Activity while clearing in-flight attempt tracking", async () => {
    const client = createQueryClient()
    let latestHook!: ReturnType<typeof useNotifications>

    function ActivityProbe() {
      const hook = useNotifications()
      useLayoutEffect(() => {
        latestHook = hook
      })
      return <output>{hook.mutationFailures.length}</output>
    }

    const view = render(
      <QueryClientProvider client={client}>
        <Activity mode="visible">
          <ActivityProbe />
        </Activity>
      </QueryClientProvider>
    )
    await waitFor(() => expect(latestHook.isLoading).toBe(false))

    api.markNotificationRead.mockRejectedValueOnce(new Error("failure before hide"))
    await act(async () => {
      await latestHook.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(latestHook.mutationFailures).toHaveLength(1))

    const inFlightRead = deferred<void>()
    api.markNotificationRead.mockImplementationOnce(() => inFlightRead.promise)
    let pendingPromise: Promise<void> = Promise.resolve()
    act(() => {
      pendingPromise = latestHook.markRead("2")
    })
    await waitFor(() => expect(api.markNotificationRead).toHaveBeenCalledTimes(2))

    act(() => {
      view.rerender(
        <QueryClientProvider client={client}>
          <Activity mode="hidden">
            <ActivityProbe />
          </Activity>
        </QueryClientProvider>
      )
    })
    act(() => {
      view.rerender(
        <QueryClientProvider client={client}>
          <Activity mode="visible">
            <ActivityProbe />
          </Activity>
        </QueryClientProvider>
      )
    })

    expect(latestHook.mutationFailures).toHaveLength(1)
    expect(latestHook.mutationFailures[0]?.ownerId).toBe("notif-user-a")
    expect(latestHook.mutationFailures[0]?.operation).toBe("mark-read")

    const caught = await actAndCaptureRejection(() => {
      inFlightRead.resolve(undefined)
      return pendingPromise
    })
    expect(caught.name).toBe("NotificationMutationSupersededError")
  })

  it("does not disturb an active bulk mutation when a stale callback from an earlier revision of the same user is invoked", async () => {
    const activeMarkAll = deferred<void>()
    api.markAllNotificationsRead.mockImplementationOnce(() => activeMarkAll.promise)
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    const staleMarkAll = result.current.markAll

    act(() => {
      setConfirmedUser("notif-user-b")
      setConfirmedUser("notif-user-a")
    })

    let activePromise: Promise<void> = Promise.resolve()
    act(() => {
      activePromise = result.current.markAll()
    })
    await waitFor(() => expect(result.current.isMarkingAll).toBe(true))

    const staleError = await actAndCaptureRejection(() => staleMarkAll())
    expect(staleError.name).toBe("NotificationAccountChangedError")
    expect(api.markAllNotificationsRead).toHaveBeenCalledTimes(1)
    expect(result.current.isMarkingAll).toBe(true)

    await act(async () => {
      activeMarkAll.resolve(undefined)
      await activePromise
    })
    await waitFor(() => expect(result.current.isMarkingAll).toBe(false))
  })

  it("assigns positive incrementing attempt ids on repeated failures for the same notification", async () => {
    api.markNotificationRead.mockRejectedValue(new Error("read failed"))
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))
    expect(result.current.mutationFailures[0]?.attemptId).toBe(1)

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures[0]?.attemptId).toBe(2))
  })

  it("updates markAll and clearAll callbacks after an account signs in", async () => {
    setConfirmedUser(null)
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })

    act(() => {
      setConfirmedUser("notif-user-a")
    })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markAll()
      await result.current.clearAll()
    })
    expect(api.markAllNotificationsRead).toHaveBeenCalledTimes(1)
    expect(api.clearNotifications).toHaveBeenCalledTimes(1)
  })
})

describe("useNotifications — mutation ownership guards, watermarks, invalidation scope, and retries", () => {
  it("ignores a late failure from a superseded attempt while a newer same-target attempt is pending", async () => {
    const firstRead = deferred<void>()
    const secondRead = deferred<void>()
    api.markNotificationRead
      .mockImplementationOnce(() => firstRead.promise)
      .mockImplementationOnce(() => secondRead.promise)
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    let firstPromise: Promise<void> = Promise.resolve()
    let secondPromise: Promise<void> = Promise.resolve()
    act(() => {
      firstPromise = result.current.markRead("1")
      secondPromise = result.current.markRead("1")
    })

    await act(async () => {
      firstRead.reject(new Error("stale failure"))
      await firstPromise.catch(() => undefined)
    })
    expect(result.current.mutationFailures).toEqual([])

    await act(async () => {
      secondRead.resolve(undefined)
      await secondPromise
    })
    expect(result.current.mutationFailures).toEqual([])
  })

  it("applies separate watermarks for markAll and clearAll across failing and succeeding operations", async () => {
    const client = createQueryClient()
    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    // 1. A markRead started after markAll succeeds is still recorded when it fails.
    await act(async () => {
      await result.current.markAll()
    })
    api.markNotificationRead.mockRejectedValueOnce(new Error("later read failed"))
    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))
    expect(result.current.mutationFailures[0]?.operation).toBe("mark-read")

    // 2. A clearAll started before markAll succeeds is NOT suppressed when clearAll fails later.
    const pendingClear = deferred<void>()
    api.clearNotifications.mockImplementationOnce(() => pendingClear.promise)
    let clearPromise: Promise<void> = Promise.resolve()
    act(() => {
      clearPromise = result.current.clearAll()
    })
    await act(async () => {
      await result.current.markAll()
    })
    await act(async () => {
      pendingClear.reject(new Error("clear failed after mark-all"))
      await clearPromise.catch(() => undefined)
    })
    await waitFor(() =>
      expect(result.current.mutationFailures.map((item) => item.operation)).toEqual(["clear"])
    )

    // 3. When both clear and mark-read failures exist, markAll clears only mark-read and preserves clear.
    api.markNotificationRead.mockRejectedValueOnce(new Error("read failed"))
    await act(async () => {
      await result.current.markRead("2").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(2))

    await act(async () => {
      await result.current.markAll()
    })
    await waitFor(() =>
      expect(result.current.mutationFailures.map((item) => item.operation)).toEqual(["clear"])
    )

    // 4. When clear, mark-all, and mark-read failures exist, clearAll clears all of them.
    api.markAllNotificationsRead.mockRejectedValueOnce(new Error("mark-all failed"))
    api.markNotificationRead.mockRejectedValueOnce(new Error("read failed"))
    await act(async () => {
      await result.current.markAll().catch(() => undefined)
      await result.current.markRead("3").catch(() => undefined)
    })
    await waitFor(() =>
      expect(result.current.mutationFailures.map((item) => item.operation)).toEqual([
        "clear",
        "mark-all",
        "mark-read",
      ])
    )

    await act(async () => {
      await result.current.clearAll()
    })
    await waitFor(() => expect(result.current.mutationFailures).toEqual([]))
  })

  it("invalidates only notifications queries after a mutation succeeds without touching unrelated queries", async () => {
    const unrelatedFetch = vi.fn<() => Promise<string>>().mockResolvedValue("unrelated-ok")
    const client = createQueryClient()
    const wrapper = createWrapper(client)

    const unrelated = renderHook(
      () =>
        useQuery({
          queryKey: ["profile", "summary"],
          queryFn: unrelatedFetch,
        }),
      { wrapper }
    )
    const hook = renderHook(() => useNotifications(), { wrapper })
    await waitFor(() => expect(unrelated.result.current.isSuccess).toBe(true))
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
    expect(unrelatedFetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      await hook.result.current.markRead("1")
    })
    await waitFor(() => expect(api.fetchNotificationsList).toHaveBeenCalledTimes(2))
    expect(unrelatedFetch).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(["profile", "summary"])?.isInvalidated).toBe(false)
  })

  it("skips cache invalidation when the account changes between mutation completion and onSuccess", async () => {
    const readGate = deferred<void>()
    api.markNotificationRead.mockImplementationOnce(() => readGate.promise)
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)

    let markPromise: Promise<void> = Promise.resolve()
    act(() => {
      markPromise = result.current.markRead("1")
    })
    await waitFor(() => expect(api.markNotificationRead).toHaveBeenCalledTimes(1))

    // Attached after mutationFn awaits readGate, so this microtask runs right after
    // mutationFn finishes and right before TanStack Query invokes onSuccess.
    void readGate.promise.then(() => {
      setConfirmedUser("notif-user-b")
    })

    const caught = await actAndCaptureRejection(() => {
      readGate.resolve(undefined)
      return markPromise
    })

    expect(caught.name).toBe("NotificationAccountChangedError")
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)
  })

  it("rejects with NotificationAccountChangedError if identity revision rotates synchronously during post-mutation invalidation", async () => {
    const client = createQueryClient()
    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    api.fetchNotificationsList.mockImplementationOnce(() => {
      setConfirmedUser("notif-user-b")
      setConfirmedUser("notif-user-a")
      return Promise.resolve(makeListResult([]))
    })

    const caught = await actAndCaptureRejection(() => result.current.markRead("1"))

    expect(caught.name).toBe("NotificationAccountChangedError")
  })

  it.each(["markRead", "markAll", "clearAll"] as const)(
    "blocks paused offline %s from calling the API when the account changes before reconnect",
    async (operation) => {
      const client = createQueryClient()
      const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      onlineManager.setOnline(false)

      let pausedPromise: Promise<void> = Promise.resolve()
      act(() => {
        pausedPromise =
          operation === "markRead" ? result.current.markRead("1") : result.current[operation]()
      })

      act(() => {
        setConfirmedUser("notif-user-b")
      })

      const caught = await actAndCaptureRejection(() => {
        onlineManager.setOnline(true)
        return pausedPromise
      })

      expect(caught.name).toBe("NotificationAccountChangedError")
      expect(api.markNotificationRead).not.toHaveBeenCalled()
      expect(api.markAllNotificationsRead).not.toHaveBeenCalled()
      expect(api.clearNotifications).not.toHaveBeenCalled()
    }
  )

  it.each(["markRead", "markAll", "clearAll"] as const)(
    "does not report MutationCache onSuccess when %s completes after switching accounts",
    async (operation) => {
      const gate = deferred<void>()
      const apiMock =
        operation === "markRead"
          ? api.markNotificationRead
          : operation === "markAll"
            ? api.markAllNotificationsRead
            : api.clearNotifications
      apiMock.mockImplementationOnce(() => gate.promise)

      const onCacheSuccess = vi.fn()
      const client = createQueryClient(new MutationCache({ onSuccess: onCacheSuccess }))
      const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      let pendingPromise: Promise<void> = Promise.resolve()
      act(() => {
        pendingPromise =
          operation === "markRead" ? result.current.markRead("1") : result.current[operation]()
      })
      await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(1))

      act(() => {
        setConfirmedUser("notif-user-b")
      })

      const caught = await actAndCaptureRejection(() => {
        gate.resolve(undefined)
        return pendingPromise
      })

      expect(caught.name).toBe("NotificationAccountChangedError")
      expect(onCacheSuccess).not.toHaveBeenCalled()
    }
  )

  it("keeps an active markAll pending state intact when a stale-revision closure for the same account is invoked", async () => {
    const rev2Gate = deferred<void>()
    api.markAllNotificationsRead.mockImplementationOnce(() => rev2Gate.promise)
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    const staleRev1MarkAll = result.current.markAll

    act(() => {
      setConfirmedUser("notif-user-b")
      setConfirmedUser("notif-user-a")
    })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    let activeMarkAllPromise: Promise<void> = Promise.resolve()
    act(() => {
      activeMarkAllPromise = result.current.markAll()
    })
    await waitFor(() => expect(result.current.isMarkingAll).toBe(true))
    expect(api.markAllNotificationsRead).toHaveBeenCalledTimes(1)

    vi.useFakeTimers()
    const caught = await actAndCaptureRejection(() => staleRev1MarkAll())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    vi.useRealTimers()
    expect(caught.name).toBe("NotificationAccountChangedError")
    expect(api.markAllNotificationsRead).toHaveBeenCalledTimes(1)
    expect(result.current.isMarkingAll).toBe(true)

    await act(async () => {
      rev2Gate.resolve(undefined)
      await activeMarkAllPromise
    })
    await waitFor(() => expect(result.current.isMarkingAll).toBe(false))
  })

  it("rejects retryMutationFailure with NotificationAccountChangedError on ownerId mismatch or stale revision closure", async () => {
    api.markNotificationRead.mockRejectedValue(new Error("read failed"))
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))
    const firstFailure = result.current.mutationFailures[0]!

    const wrongOwnerError = await captureRejection(() =>
      result.current.retryMutationFailure({ ...firstFailure, ownerId: "notif-user-other" })
    )
    expect(wrongOwnerError.name).toBe("NotificationAccountChangedError")
    expect(api.markNotificationRead).toHaveBeenCalledTimes(1)

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures[0]?.attemptId).toBe(2))
    const staleRetryClosure = result.current.retryMutationFailure

    const supersededError = await captureRejection(() => staleRetryClosure(firstFailure))
    expect(supersededError.name).toBe("NotificationMutationSupersededError")

    act(() => {
      setConfirmedUser("notif-user-b")
      setConfirmedUser("notif-user-a")
    })

    const rotatedRevisionError = await captureRejection(() => staleRetryClosure(firstFailure))
    expect(rotatedRevisionError.name).toBe("NotificationAccountChangedError")
  })
})

describe("useNotifications — bulk pending flags across lifecycle and identity transitions", () => {
  it("tracks isMarkingAll and isClearing as true while pending for the current owner and false once settled or after switching", async () => {
    const markAllGate = deferred<void>()
    const clearGate = deferred<void>()
    api.markAllNotificationsRead.mockImplementationOnce(() => markAllGate.promise)
    api.clearNotifications.mockImplementationOnce(() => clearGate.promise)

    const client = createQueryClient()
    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(result.current.isMarkingAll).toBe(false)
    expect(result.current.isClearing).toBe(false)

    let markAllPromise: Promise<void> = Promise.resolve()
    act(() => {
      markAllPromise = result.current.markAll()
    })
    await waitFor(() => expect(result.current.isMarkingAll).toBe(true))
    expect(result.current.isClearing).toBe(false)

    await act(async () => {
      markAllGate.resolve(undefined)
      await markAllPromise
    })
    await waitFor(() => expect(result.current.isMarkingAll).toBe(false))

    let clearPromise: Promise<void> = Promise.resolve()
    act(() => {
      clearPromise = result.current.clearAll()
    })
    await waitFor(() => expect(result.current.isClearing).toBe(true))
    expect(result.current.isMarkingAll).toBe(false)

    await act(async () => {
      clearGate.resolve(undefined)
      await clearPromise
    })
    await waitFor(() => expect(result.current.isClearing).toBe(false))

    const secondMarkAllGate = deferred<void>()
    const secondClearGate = deferred<void>()
    api.markAllNotificationsRead.mockImplementationOnce(() => secondMarkAllGate.promise)
    api.clearNotifications.mockImplementationOnce(() => secondClearGate.promise)

    let switchedMarkAll: Promise<void> = Promise.resolve()
    let switchedClear: Promise<void> = Promise.resolve()
    act(() => {
      switchedMarkAll = result.current.markAll()
      switchedClear = result.current.clearAll()
    })
    await waitFor(() => {
      expect(result.current.isMarkingAll).toBe(true)
      expect(result.current.isClearing).toBe(true)
    })

    act(() => {
      setConfirmedUser("notif-user-b")
    })
    expect(result.current.isMarkingAll).toBe(false)
    expect(result.current.isClearing).toBe(false)

    await act(async () => {
      secondMarkAllGate.resolve(undefined)
      secondClearGate.resolve(undefined)
      await switchedMarkAll.catch(() => undefined)
      await switchedClear.catch(() => undefined)
    })
  })
})

describe("useNotifications — cross-tab sync, stale failure pruning, and markRead race suppression", () => {
  it("broadcasts markRead, markAll, and clearAll to ecosystem.notifications.sync and invalidates only notifications in other tabs", async () => {
    const bc = installBroadcastChannel()
    const syncChannel = "ecosystem.notifications.sync"
    let listVersion = 0
    api.fetchNotificationsList.mockImplementation(() => {
      listVersion += 1
      return Promise.resolve(
        makeListResult([makeEntry("1", { title: `Notification v${listVersion}` })])
      )
    })
    const unrelatedFetch = vi.fn<() => Promise<string>>().mockResolvedValue("unrelated-ok")
    const clientA = createQueryClient()
    const clientB = createQueryClient()
    const wrapperA = createWrapper(clientA)
    const wrapperB = createWrapper(clientB)

    const unrelatedB = renderHook(
      () =>
        useQuery({
          queryKey: ["profile", "summary"],
          queryFn: unrelatedFetch,
        }),
      { wrapper: wrapperB }
    )
    const tabA = renderHook(() => useNotifications(), { wrapper: wrapperA })
    const tabB = renderHook(() => useNotifications(), { wrapper: wrapperB })

    await waitFor(() => expect(unrelatedB.result.current.isSuccess).toBe(true))
    await waitFor(() => expect(tabA.result.current.isLoading).toBe(false))
    await waitFor(() => expect(tabB.result.current.isLoading).toBe(false))

    const syncMessages = () => bc.posted.filter((entry) => entry.name === syncChannel)
    const tabBInitialUpdates = clientB.getQueryState(NOTIFICATIONS_QUERY_KEY)?.dataUpdateCount ?? 0

    expect(syncMessages()).toHaveLength(0)

    await act(async () => {
      await tabA.result.current.markRead("1")
    })
    await waitFor(() => {
      expect(syncMessages()).toHaveLength(1)
      expect(clientB.getQueryState(NOTIFICATIONS_QUERY_KEY)?.dataUpdateCount).toBe(
        tabBInitialUpdates + 1
      )
    })

    await act(async () => {
      await tabA.result.current.markAll()
    })
    await waitFor(() => {
      expect(syncMessages()).toHaveLength(2)
      expect(clientB.getQueryState(NOTIFICATIONS_QUERY_KEY)?.dataUpdateCount).toBe(
        tabBInitialUpdates + 2
      )
    })

    await act(async () => {
      await tabA.result.current.clearAll()
    })
    await waitFor(() => {
      expect(syncMessages()).toHaveLength(3)
      expect(clientB.getQueryState(NOTIFICATIONS_QUERY_KEY)?.dataUpdateCount).toBe(
        tabBInitialUpdates + 3
      )
    })

    expect(unrelatedFetch).toHaveBeenCalledTimes(1)
    expect(clientB.getQueryState(["profile", "summary"])?.isInvalidated).toBe(false)

    tabA.unmount()
    tabB.unmount()
    expect(bc.openCount(syncChannel)).toBe(0)
  })

  it("logs a warning when invalidating notifications from a cross-tab sync message rejects", async () => {
    installBroadcastChannel()
    const syncError = new Error("sync invalidate failed")
    const clientA = createQueryClient()
    const clientB = createQueryClient()

    const tabA = renderHook(() => useNotifications(), { wrapper: createWrapper(clientA) })
    const tabB = renderHook(() => useNotifications(), { wrapper: createWrapper(clientB) })
    await waitFor(() => expect(tabA.result.current.isLoading).toBe(false))
    await waitFor(() => expect(tabB.result.current.isLoading).toBe(false))

    const invalidateSpy = vi.spyOn(clientB, "invalidateQueries").mockRejectedValueOnce(syncError)
    try {
      await act(async () => {
        await tabA.result.current.markRead("1")
      })

      await waitFor(() => {
        expect(logWarning).toHaveBeenCalledTimes(1)
        expect(logWarning).toHaveBeenCalledWith(expect.stringMatching(/\S/), syncError)
      })
    } finally {
      invalidateSpy.mockRestore()
    }
  })

  it("completes mutations and refetches when BroadcastChannel is unavailable", async () => {
    vi.stubGlobal("BroadcastChannel", undefined)
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    const initialFetchCalls = api.fetchNotificationsList.mock.calls.length
    const initialUpdateCount = client.getQueryState(NOTIFICATIONS_QUERY_KEY)?.dataUpdateCount ?? 0

    await act(async () => {
      await result.current.markRead("1")
    })

    expect(api.markNotificationRead).toHaveBeenCalledTimes(1)
    expect(api.markNotificationRead).toHaveBeenCalledWith("1")
    await waitFor(() => {
      expect(api.fetchNotificationsList).toHaveBeenCalledTimes(initialFetchCalls + 1)
      expect(client.getQueryState(NOTIFICATIONS_QUERY_KEY)?.dataUpdateCount).toBe(
        initialUpdateCount + 1
      )
    })
  })

  it("rebinds the cross-tab sync listener to the new QueryClient when it changes", async () => {
    installBroadcastChannel()
    const senderClient = createQueryClient()
    const clientA = createQueryClient()
    const clientB = createQueryClient()

    function ReceiverProbe() {
      useNotifications()
      return null
    }

    const sender = renderHook(() => useNotifications(), { wrapper: createWrapper(senderClient) })
    const receiver = render(
      <QueryClientProvider client={clientA}>
        <ReceiverProbe />
      </QueryClientProvider>
    )

    await waitFor(() => expect(sender.result.current.isLoading).toBe(false))
    await waitFor(() => {
      expect(clientA.getQueryState(NOTIFICATIONS_QUERY_KEY)?.status).toBe("success")
    })

    receiver.rerender(
      <QueryClientProvider client={clientB}>
        <ReceiverProbe />
      </QueryClientProvider>
    )

    clientB.setQueryData(NOTIFICATIONS_QUERY_KEY, {
      pages: [
        {
          items: [makeEntry("b-1")],
          unread: 1,
          hasMore: false,
          nextCursor: null,
        },
      ],
      pageParams: [undefined],
    })
    const clientAUpdatesBefore =
      clientA.getQueryState(NOTIFICATIONS_QUERY_KEY)?.dataUpdateCount ?? 0

    await act(async () => {
      await sender.result.current.markRead("1")
    })

    await waitFor(() => {
      expect(clientB.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(true)
    })
    expect(clientA.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)
    expect(clientA.getQueryState(NOTIFICATIONS_QUERY_KEY)?.dataUpdateCount).toBe(
      clientAUpdatesBefore
    )
  })

  it("retains a mark-read failure when the loaded list changes during an in-flight refetch", async () => {
    const unloadedId = "11111111-2222-3333-4444-555555555555"
    const pendingRefetch = deferred<NotificationsListResult>()
    api.fetchNotificationsList
      .mockResolvedValueOnce(makeListResult([makeEntry("1")]))
      .mockImplementationOnce(() => pendingRefetch.promise)
    api.markNotificationRead.mockRejectedValueOnce(new Error("mark-read failed"))

    const client = createQueryClient()
    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markRead(unloadedId).catch(() => undefined)
    })
    await waitFor(() =>
      expect(
        result.current.mutationFailures.map((failure) =>
          failure.operation === "mark-read" ? failure.notificationId : failure.operation
        )
      ).toEqual([unloadedId])
    )

    act(() => {
      void result.current.refetch()
    })
    await waitFor(() => expect(result.current.isRefetching).toBe(true))

    type CachedNotificationPages = {
      pages: Array<{
        items: NotificationEntry[]
        unread: number
        hasMore: boolean
        nextCursor: string | null
      }>
      pageParams: Array<string | undefined>
    }
    act(() => {
      client.setQueryData<CachedNotificationPages>(NOTIFICATIONS_QUERY_KEY, {
        pages: [
          {
            items: [makeEntry("1"), makeEntry("2")],
            unread: 2,
            hasMore: false,
            nextCursor: null,
          },
        ],
        pageParams: [undefined],
      })
    })
    await waitFor(() => expect(result.current.data.map((item) => item.id)).toEqual(["1", "2"]))
    expect(result.current.isRefetching).toBe(true)
    expect(
      result.current.mutationFailures.map((failure) =>
        failure.operation === "mark-read" ? failure.notificationId : failure.operation
      )
    ).toEqual([unloadedId])

    act(() => {
      pendingRefetch.resolve(makeListResult([makeEntry(unloadedId, { read: false })]))
    })
    await waitFor(() => expect(result.current.isRefetching).toBe(false))
    expect(
      result.current.mutationFailures.map((failure) =>
        failure.operation === "mark-read" ? failure.notificationId : failure.operation
      )
    ).toEqual([unloadedId])
  })

  it("prunes a mark-read failure once a fresh notification list load no longer contains that notification id", async () => {
    const staleId = "11111111-2222-3333-4444-555555555555"
    const keptId = "22222222-3333-4444-5555-666666666666"
    api.fetchNotificationsList
      .mockResolvedValueOnce(makeListResult([makeEntry(staleId), makeEntry(keptId)]))
      .mockResolvedValue(makeListResult([makeEntry(keptId)]))
    api.markNotificationRead
      .mockRejectedValueOnce(new Error("not found"))
      .mockRejectedValueOnce(new Error("temporary failure"))

    const client = createQueryClient()
    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.data.map((item) => item.id)).toEqual([staleId, keptId])

    await act(async () => {
      await result.current.markRead(staleId).catch(() => undefined)
      await result.current.markRead(keptId).catch(() => undefined)
    })
    await waitFor(() =>
      expect(
        result.current.mutationFailures.map((failure) =>
          failure.operation === "mark-read" ? failure.notificationId : failure.operation
        )
      ).toEqual([staleId, keptId])
    )

    await act(async () => {
      await result.current.refetch()
    })

    await waitFor(() => expect(result.current.data.map((item) => item.id)).toEqual([keptId]))
    await waitFor(() =>
      expect(
        result.current.mutationFailures.map((failure) =>
          failure.operation === "mark-read" ? failure.notificationId : failure.operation
        )
      ).toEqual([keptId])
    )
  })

  it.each([false, true])(
    "prunes a mark-read failure once a fresh list marks that item read (hasMore: %s)",
    async (hasMore) => {
      const readId = "11111111-2222-3333-4444-555555555555"
      const unreadId = "22222222-3333-4444-5555-666666666666"
      const pageMeta = hasMore
        ? { has_more: true, next_cursor: "cursor-2" }
        : { has_more: false, next_cursor: null }
      api.fetchNotificationsList
        .mockResolvedValueOnce(
          makeListResult(
            [makeEntry(readId, { read: false }), makeEntry(unreadId, { read: false })],
            pageMeta
          )
        )
        .mockResolvedValue(
          makeListResult(
            [makeEntry(readId, { read: true }), makeEntry(unreadId, { read: false })],
            pageMeta
          )
        )
      api.markNotificationRead
        .mockRejectedValueOnce(new Error("read failed"))
        .mockRejectedValueOnce(new Error("still unread"))

      const client = createQueryClient()
      const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      await act(async () => {
        await result.current.markRead(readId).catch(() => undefined)
        await result.current.markRead(unreadId).catch(() => undefined)
      })
      await waitFor(() =>
        expect(
          result.current.mutationFailures.map((failure) =>
            failure.operation === "mark-read" ? failure.notificationId : failure.operation
          )
        ).toEqual([readId, unreadId])
      )

      await act(async () => {
        await result.current.refetch()
      })

      await waitFor(() =>
        expect(result.current.data.find((item) => item.id === readId)?.read).toBe(true)
      )
      await waitFor(() =>
        expect(
          result.current.mutationFailures.map((failure) =>
            failure.operation === "mark-read" ? failure.notificationId : failure.operation
          )
        ).toEqual([unreadId])
      )
    }
  )

  it("retains a mark-read failure missing from the loaded page while hasMore is true", async () => {
    const unloadedId = "11111111-2222-3333-4444-555555555555"
    const keptId = "22222222-3333-4444-5555-666666666666"
    const pageMeta = { has_more: true, next_cursor: "cursor-2" }
    api.fetchNotificationsList
      .mockResolvedValueOnce(
        makeListResult(
          [makeEntry(unloadedId, { read: false }), makeEntry(keptId, { read: false })],
          pageMeta
        )
      )
      .mockResolvedValue(makeListResult([makeEntry(keptId, { read: false })], pageMeta))
    api.markNotificationRead.mockRejectedValueOnce(new Error("failed on page 1"))

    const client = createQueryClient()
    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markRead(unloadedId).catch(() => undefined)
    })
    await waitFor(() =>
      expect(
        result.current.mutationFailures.map((failure) =>
          failure.operation === "mark-read" ? failure.notificationId : failure.operation
        )
      ).toEqual([unloadedId])
    )

    await act(async () => {
      await result.current.refetch()
    })

    await waitFor(() => expect(result.current.data.map((item) => item.id)).toEqual([keptId]))
    await waitFor(() => expect(result.current.isRefetching).toBe(false))
    expect(
      result.current.mutationFailures.map((failure) =>
        failure.operation === "mark-read" ? failure.notificationId : failure.operation
      )
    ).toEqual([unloadedId])
  })

  it("suppresses a racing markRead failure after an earlier overlapping markRead for the same id succeeded, while still reporting later failures", async () => {
    const firstRead = deferred<void>()
    const secondRead = deferred<void>()
    api.markNotificationRead
      .mockImplementationOnce(() => firstRead.promise)
      .mockImplementationOnce(() => secondRead.promise)
      .mockRejectedValueOnce(new Error("real failure"))
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    let firstCall: Promise<void> = Promise.resolve()
    let secondCall: Promise<void> = Promise.resolve()
    act(() => {
      firstCall = result.current.markRead("1")
      secondCall = result.current.markRead("1")
    })
    await waitFor(() => expect(api.markNotificationRead).toHaveBeenCalledTimes(2))

    await act(async () => {
      firstRead.resolve(undefined)
      await firstCall.catch((error: unknown) => {
        if (!(error instanceof Error) || error.name !== "NotificationMutationSupersededError") {
          throw error
        }
      })
    })

    await act(async () => {
      secondRead.reject(new Error("already read"))
      await secondCall.catch(() => undefined)
    })
    expect(result.current.mutationFailures).toEqual([])

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))
    expect(result.current.mutationFailures[0]?.operation).toBe("mark-read")
  })

  it("clears a newer markRead failure when an earlier overlapping markRead succeeds", async () => {
    const firstRead = deferred<void>()
    const secondRead = deferred<void>()
    api.markNotificationRead
      .mockImplementationOnce(() => firstRead.promise)
      .mockImplementationOnce(() => secondRead.promise)
    const client = createQueryClient()

    const { result } = renderHook(() => useNotifications(), { wrapper: createWrapper(client) })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    let firstCall: Promise<void> = Promise.resolve()
    let secondCall: Promise<void> = Promise.resolve()
    act(() => {
      firstCall = result.current.markRead("1")
      secondCall = result.current.markRead("1")
    })
    await waitFor(() => expect(api.markNotificationRead).toHaveBeenCalledTimes(2))

    await act(async () => {
      secondRead.reject(new Error("transient failure"))
      await secondCall.catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))

    await act(async () => {
      firstRead.resolve(undefined)
      await firstCall.catch((error: unknown) => {
        if (!(error instanceof Error) || error.name !== "NotificationMutationSupersededError") {
          throw error
        }
      })
    })
    await waitFor(() => expect(result.current.mutationFailures).toEqual([]))
  })
})
