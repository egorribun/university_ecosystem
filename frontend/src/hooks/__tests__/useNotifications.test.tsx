type _MockedModuleType1 = typeof import("@/api/generated")
type _MockedModuleType2 = typeof import("@/api/notifications")
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { persistOptions } from "@/app/queryClient"
import { useAuthStore } from "@/stores/useAuthStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import type { UserState } from "@/types/Auth"
import { SCHEDULE_CHECK_FRESH_MS, useNotifications } from "../useNotifications"
import { navigateAfterNotificationRead } from "@/components/feedback/NotificationsBell"
import type { NotificationEntry, NotificationsListResult } from "@/api/notifications"

const { generatedCheckSchedule, generatedListNotifications, logWarning } = vi.hoisted(() => ({
  generatedCheckSchedule: vi.fn(),
  generatedListNotifications: vi.fn(),
  logWarning: vi.fn(),
}))

vi.mock("@/app/logger", () => ({ logWarning }))
vi.mock("@/api/generated", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType1>()),
  checkScheduleAndGenerateApiV1NotificationsCheckSchedulePost: generatedCheckSchedule,
  listNotificationsApiV1NotificationsGet: generatedListNotifications,
}))

/**
 * useNotifications — list query + markRead/markAll/clearAll mutations +
 * cursor-paginated fetchMore (merge + dedup) + a mount-time checkSchedule
 * side effect.
 *
 * `@/api/notifications` is module-mocked, so the network never fires and the
 * setupTests contract validator (which only runs on MSW `response:mocked`
 * events) is never engaged — this is why the hook can be driven deterministically
 * here where s11 had to defer it. Coverage of the hook's own logic (normalize,
 * mutation callbacks, the fetchMore setQueryData merge/dedup) is unaffected by
 * the module being mocked: the hook code still executes.
 */

vi.mock("@/api/notifications", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType2>()),
  fetchNotificationsList: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  clearNotifications: vi.fn(),
}))

import {
  clearNotifications,
  fetchNotificationsList,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/api/notifications"

const entry = (id: string, over: Partial<NotificationEntry> = {}): NotificationEntry => ({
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
})

const listResult = (
  items: NotificationEntry[],
  over: Partial<NotificationsListResult> = {}
): NotificationsListResult => ({
  items,
  unread_count: items.filter((i) => !i.read).length,
  has_more: false,
  next_cursor: null,
  ...over,
})

const checkScheduleSuccess = {
  data: { items: [], unread_count: 0, has_more: false, next_cursor: null },
  status: 200,
  statusText: "OK",
  headers: {},
  config: { headers: {} },
  request: {},
  error: undefined,
}

function setup() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  })
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  )
  return { qc, wrapper, ...renderHook(() => useNotifications(), { wrapper }) }
}

beforeEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
  vi.clearAllMocks()
  useAuthStore.setState({
    user: { id: "notifications-test-user" } as UserState,
    loading: false,
  })
  generatedCheckSchedule.mockResolvedValue(checkScheduleSuccess)
  vi.mocked(markNotificationRead).mockResolvedValue(undefined as never)
  vi.mocked(markAllNotificationsRead).mockResolvedValue(undefined as never)
  vi.mocked(clearNotifications).mockResolvedValue(undefined as never)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("useNotifications — list query", () => {
  it("uses the stable server identity snapshot when rendered on the server", () => {
    function ServerProbe() {
      const notifications = useNotifications()
      return <span>{notifications.data.length}</span>
    }

    const markup = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <ServerProbe />
      </QueryClientProvider>
    )

    expect(markup).toContain("<span>0</span>")
  })

  it("invalidates once for duplicate live/Web Push messages with the same canonical id", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
    const listeners = new Set<(event: MessageEvent) => void>()
    const serviceWorker = {
      addEventListener: vi.fn((_type: string, listener: (event: MessageEvent) => void) => {
        listeners.add(listener)
      }),
      removeEventListener: vi.fn((_type: string, listener: (event: MessageEvent) => void) => {
        listeners.delete(listener)
      }),
    }
    vi.stubGlobal("navigator", { ...navigator, serviceWorker })

    const { result, unmount } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(fetchNotificationsList).toHaveBeenCalledTimes(1)

    const message = new MessageEvent("message", {
      data: {
        type: "PUSH_NOTIFICATION",
        notificationId: "018f10c0-0000-7000-8000-000000000001",
        recipientUserId: "notifications-test-user",
      },
    })
    for (const listener of listeners) listener(message)
    for (const listener of listeners) listener(message)

    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))
    unmount()
    expect(serviceWorker.removeEventListener).toHaveBeenCalledOnce()
  })

  it("normalizes the list response (url→link, unread_count→unreadCount, paging)", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(
      listResult([entry("1"), entry("2", { read: true, url: null })], {
        has_more: true,
        next_cursor: "cursor-2",
      })
    )
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(result.current.data).toHaveLength(2)
    expect(result.current.data[0]!.link).toBe("/notifications/1")
    expect(result.current.data[1]!.link).toBeUndefined()
    expect(result.current.unreadCount).toBe(1)
    expect(result.current.hasMore).toBe(true)
    expect(result.current.nextCursor).toBe("cursor-2")
  })

  it("keeps the notification list out of the persisted query cache", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { qc, result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    const query = qc.getQueryCache().find({ queryKey: ["notifications", "list"], exact: true })
    expect(query?.state.status).toBe("success")
    expect(persistOptions.dehydrateOptions?.shouldDehydrateQuery?.(query!)).toBe(false)
  })

  it("checks the schedule exactly once on mount", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(generatedCheckSchedule).toHaveBeenCalledTimes(1)
  })

  describe("sharing the schedule check", () => {
    it("asks the server once for every bell mounted on the page", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      const first = setup()
      const second = renderHook(() => useNotifications(), { wrapper: first.wrapper })
      await waitFor(() => expect(first.result.current.isLoading).toBe(false))
      await waitFor(() => expect(second.result.current.isLoading).toBe(false))

      expect(generatedCheckSchedule).toHaveBeenCalledTimes(1)
    })

    it("does not ask again when a route change mounts the bell within the minute", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      const first = setup()
      await waitFor(() => expect(first.result.current.isLoading).toBe(false))
      first.unmount()

      const next = renderHook(() => useNotifications(), { wrapper: first.wrapper })
      await waitFor(() => expect(next.result.current.isLoading).toBe(false))

      expect(generatedCheckSchedule).toHaveBeenCalledTimes(1)
    })

    it("does not ask again after the sign-in clears the query cache", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      const first = setup()
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(1))
      first.unmount()
      first.qc.clear()

      const next = renderHook(() => useNotifications(), { wrapper: first.wrapper })
      await waitFor(() => expect(next.result.current.isLoading).toBe(false))

      expect(generatedCheckSchedule).toHaveBeenCalledTimes(1)
    })

    it("ignores a check that fails after the bell unmounted", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      let rejectCheck: (reason: unknown) => void = () => undefined
      generatedCheckSchedule.mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectCheck = reject
        })
      )
      const first = setup()
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(1))
      first.unmount()

      rejectCheck(new Error("late failure"))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(logWarning).not.toHaveBeenCalled()
    })

    it("ignores a check reply that arrives after the bell unmounted", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      const reply = {
        ...checkScheduleSuccess,
        data: {
          items: [entry("reminder-late")],
          unread_count: 1,
          has_more: false,
          next_cursor: null,
        },
      }
      let resolveCheck: (value: typeof reply) => void = () => undefined
      generatedCheckSchedule.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveCheck = resolve
        })
      )
      const first = setup()
      await waitFor(() => expect(first.result.current.isLoading).toBe(false))
      first.unmount()
      const invalidate = vi.spyOn(first.qc, "invalidateQueries")

      resolveCheck(reply)
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(invalidate).not.toHaveBeenCalled()
    })

    it("asks at mount and not again when the account is confirmed afterwards", async () => {
      useAuthStore.setState({ user: null, loading: true })
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      setup()
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(1))

      act(() => {
        useAuthStore.setState({
          user: { id: "notifications-test-user" } as UserState,
          loading: false,
        })
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(generatedCheckSchedule).toHaveBeenCalledTimes(1)
    })

    it("does not ask again when the account signs out within the minute", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      setup()
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(1))

      act(() => {
        useAuthStore.setState({ user: null, loading: false })
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(generatedCheckSchedule).toHaveBeenCalledTimes(1)
    })

    it("asks again for another account on the same client", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      setup()
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(1))

      act(() => {
        useAuthStore.setState({ user: { id: "another-test-user" } as UserState, loading: false })
      })

      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(2))
    })

    it("keeps a newer account's check when an older one fails late", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      let failFirst!: (reason: Error) => void
      generatedCheckSchedule.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failFirst = reject
          })
      )
      const first = setup()
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(1))
      act(() => {
        useAuthStore.setState({ user: { id: "another-test-user" } as UserState, loading: false })
      })
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(2))

      failFirst(new Error("offline"))
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      // The failure belongs to the account that signed out; no bell reports it.
      expect(logWarning).not.toHaveBeenCalled()
      first.unmount()
      renderHook(() => useNotifications(), { wrapper: first.wrapper })
      await act(async () => {
        await Promise.resolve()
      })

      expect(generatedCheckSchedule).toHaveBeenCalledTimes(2)
    })

    it("asks again once the minute has passed", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        const first = setup()
        await waitFor(() => expect(first.result.current.isLoading).toBe(false))
        first.unmount()

        vi.setSystemTime(Date.now() + SCHEDULE_CHECK_FRESH_MS + 1)
        const next = renderHook(() => useNotifications(), { wrapper: first.wrapper })
        await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(next.result.current.isLoading).toBe(false))
      } finally {
        vi.useRealTimers()
      }
    })

    it("lets the next mount retry a check that failed", async () => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))
      generatedCheckSchedule.mockRejectedValueOnce(new Error("offline"))
      const first = setup()
      await waitFor(() => expect(logWarning).toHaveBeenCalledTimes(1))
      first.unmount()

      renderHook(() => useNotifications(), { wrapper: first.wrapper })
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(2))
    })
  })

  describe("after the schedule check", () => {
    const checkReply = (items: NotificationEntry[]) => ({
      ...checkScheduleSuccess,
      data: { items, unread_count: items.length, has_more: false, next_cursor: null },
    })

    it("refetches the list when the check returned a reminder the list lacks", async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      generatedCheckSchedule.mockImplementationOnce(async () => {
        await held
        return checkReply([entry("reminder-1"), entry("1")])
      })
      vi.mocked(fetchNotificationsList)
        .mockResolvedValueOnce(listResult([entry("1")]))
        .mockResolvedValue(listResult([entry("reminder-1"), entry("1")]))
      const { result } = setup()
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      expect(fetchNotificationsList).toHaveBeenCalledTimes(1)

      release()

      await waitFor(() =>
        expect(result.current.data.map((item) => item.id)).toContain("reminder-1")
      )
      expect(fetchNotificationsList).toHaveBeenCalledTimes(2)
    })

    it("leaves the list alone when the check returned nothing new", async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      generatedCheckSchedule.mockImplementationOnce(async () => {
        await held
        return checkReply([entry("1")])
      })
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
      const { result } = setup()
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      release()
      await act(async () => {
        await Promise.resolve()
      })

      expect(fetchNotificationsList).toHaveBeenCalledTimes(1)
    })

    it("does not refetch a list that is still loading", async () => {
      let finishList!: (value: NotificationsListResult) => void
      vi.mocked(fetchNotificationsList).mockReturnValue(
        new Promise<NotificationsListResult>((resolve) => {
          finishList = resolve
        })
      )
      generatedCheckSchedule.mockResolvedValueOnce(checkReply([entry("reminder-1")]))
      const { result } = setup()
      await waitFor(() => expect(generatedCheckSchedule).toHaveBeenCalledTimes(1))
      await act(async () => {
        await Promise.resolve()
      })

      finishList(listResult([entry("reminder-1")]))
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(fetchNotificationsList).toHaveBeenCalledTimes(1)
    })
  })

  it("contains and reports a fulfilled SDK schedule error through the real wrapper", async () => {
    const failure = {
      detail: [{ loc: ["query"], msg: "invalid", type: "validation" }],
    }
    generatedCheckSchedule.mockResolvedValueOnce({
      data: undefined,
      error: failure,
      name: "AxiosError",
      message: "Request failed with status code 422",
      code: "ERR_BAD_REQUEST",
      config: { headers: {} },
      request: {},
      response: {
        data: failure,
        status: 422,
        statusText: "Unprocessable Entity",
        headers: {},
        config: { headers: {} },
      },
      status: 422,
      isAxiosError: true,
      toJSON: () => ({}),
    })
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([]))

    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await waitFor(() =>
      expect(logWarning).toHaveBeenCalledWith("Failed to generate schedule notifications", failure)
    )
  })

  it("surfaces an error when the list request rejects", async () => {
    vi.mocked(fetchNotificationsList).mockRejectedValue(new Error("boom"))
    const { result } = setup()
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toEqual([])
    expect(result.current.unreadCount).toBe(0)
  })

  it("forwards TanStack Query's AbortSignal through fetchNotificationsList to the SDK", async () => {
    const { fetchNotificationsList: realFetchNotificationsList } =
      await vi.importActual<_MockedModuleType2>("@/api/notifications")
    let receivedSignal: AbortSignal | undefined
    let resolveList: ((value: { data: NotificationsListResult }) => void) | undefined
    generatedListNotifications.mockImplementationOnce((options?: { signal?: AbortSignal }) => {
      receivedSignal = options?.signal
      return new Promise((resolve) => {
        resolveList = resolve
      })
    })
    vi.mocked(fetchNotificationsList).mockImplementationOnce(realFetchNotificationsList)

    const { qc, unmount } = setup()
    try {
      await waitFor(() => expect(generatedListNotifications).toHaveBeenCalledTimes(1))

      expect(receivedSignal).toBeInstanceOf(AbortSignal)
      expect(receivedSignal?.aborted).toBe(false)

      await qc.cancelQueries({ queryKey: ["notifications", "list"] })
      expect(receivedSignal?.aborted).toBe(true)
    } finally {
      resolveList?.({ data: listResult([]) })
      unmount()
    }
  })
})

describe("useNotifications — loaded pages survive a refetch", () => {
  it("keeps later pages after a mutation refetches the list", async () => {
    vi.mocked(fetchNotificationsList).mockImplementation((params) =>
      params?.cursor === "c1"
        ? Promise.resolve(listResult([entry("3")], { has_more: false }))
        : Promise.resolve(
            listResult([entry("1"), entry("2")], {
              has_more: true,
              next_cursor: "c1",
            })
          )
    )
    const { qc, result } = setup()
    await waitFor(() => expect(result.current.data).toHaveLength(2))
    await act(async () => {
      await result.current.fetchMore("c1")
    })
    await waitFor(() => expect(result.current.data.map((i) => i.id)).toEqual(["1", "2", "3"]))

    await act(async () => {
      await result.current.markRead("1")
    })

    // The refetch replays every loaded page, so the second page is requested again.
    await waitFor(() =>
      expect(vi.mocked(fetchNotificationsList).mock.calls.length).toBeGreaterThanOrEqual(4)
    )
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    expect(result.current.data.map((i) => i.id)).toEqual(["1", "2", "3"])
    expect(result.current.hasMore).toBe(false)
  })
})

describe("useNotifications — mutations invalidate the list", () => {
  it("markRead calls the API with the id and refetches the list", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markRead("1")
    })
    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledWith("1"))
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))
  })

  it("markAll calls the API and refetches the list", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markAll()
    })
    await waitFor(() => expect(markAllNotificationsRead).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))
  })

  it("clearAll calls the API and refetches the list", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.clearAll()
    })
    await waitFor(() => expect(clearNotifications).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))
  })

  it("reports background invalidation failures without delaying a successful mutation", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { qc, result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    vi.spyOn(qc, "invalidateQueries").mockRejectedValueOnce(new Error("refetch failed"))

    await act(async () => {
      await result.current.markRead("1")
    })
    await waitFor(() =>
      expect(logWarning).toHaveBeenCalledWith(
        "Failed to refresh notifications after a mutation",
        new Error("refetch failed")
      )
    )
  })

  it.each(["markAll", "clearAll"] as const)(
    "%s obsoletes an earlier item-read failure and its retry target",
    async (operation) => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
      vi.mocked(markNotificationRead).mockRejectedValueOnce(new Error("read failed"))
      const { result } = setup()
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      await act(async () => {
        await result.current.markRead("1").catch(() => undefined)
      })
      await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))
      const obsoleteFailure = result.current.mutationFailures[0]!

      await act(async () => {
        await result.current[operation]()
      })

      expect(result.current.mutationFailures).toEqual([])
      await expect(result.current.retryMutationFailure(obsoleteFailure)).rejects.toThrow(
        "no longer current"
      )
    }
  )

  it("drops an account A failure and refuses its retry after switching to account B", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    vi.mocked(markNotificationRead).mockRejectedValueOnce(new Error("request failed"))
    useAuthStore.setState({
      user: { id: "notifications-account-A" } as UserState,
      loading: false,
    })
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))
    const failedAccountAOperation = result.current.mutationFailures[0]!
    expect(failedAccountAOperation).toMatchObject({
      operation: "mark-read",
      ownerId: "notifications-account-A",
      notificationId: "1",
    })

    act(() => {
      useAuthStore.setState({
        user: { id: "notifications-account-B" } as UserState,
        loading: false,
      })
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(0))
    await expect(result.current.retryMutationFailure(failedAccountAOperation)).rejects.toThrow(
      "account changed"
    )
    expect(markNotificationRead).toHaveBeenCalledTimes(1)
  })

  it("rejects callbacks captured under an old account and all actions without an account", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    useAuthStore.setState({
      user: { id: "notifications-account-A" } as UserState,
      loading: false,
    })
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    const markReadFromAccountA = result.current.markRead

    act(() => {
      useAuthStore.setState({
        user: { id: "notifications-account-B" } as UserState,
        loading: false,
      })
    })
    await expect(markReadFromAccountA("1")).rejects.toThrow("account changed")
    expect(markNotificationRead).not.toHaveBeenCalled()

    act(() => {
      useAuthStore.setState({ user: null, loading: false })
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(0))
    await expect(result.current.markRead("1")).rejects.toThrow("account changed")
    await expect(result.current.markAll()).rejects.toThrow("account changed")
    await expect(result.current.clearAll()).rejects.toThrow("account changed")
    expect(markNotificationRead).not.toHaveBeenCalled()
    expect(markAllNotificationsRead).not.toHaveBeenCalled()
    expect(clearNotifications).not.toHaveBeenCalled()
  })

  it("expires an account failure when the same user returns under a new identity revision", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    vi.mocked(markNotificationRead).mockRejectedValueOnce(new Error("request failed"))
    useAuthStore.setState({
      user: { id: "notifications-account-A" } as UserState,
      loading: false,
    })
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))
    const failedOperation = result.current.mutationFailures[0]!

    act(() => {
      useAuthStore.setState({
        user: { id: "notifications-account-B" } as UserState,
        loading: false,
      })
      useAuthStore.setState({
        user: { id: "notifications-account-A" } as UserState,
        loading: false,
      })
    })

    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(0))
    await expect(result.current.retryMutationFailure(failedOperation)).rejects.toThrow(
      "account changed"
    )
    expect(markNotificationRead).toHaveBeenCalledTimes(1)
  })

  it("does not navigate when account A's pending mark-read succeeds after switching to account B", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    let resolveRead!: () => void
    const readGate = new Promise<void>((resolve) => {
      resolveRead = resolve
    })
    vi.mocked(markNotificationRead).mockImplementationOnce(() => readGate as never)
    useAuthStore.setState({
      user: { id: "notifications-account-A" } as UserState,
      loading: false,
    })
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    const navigate = vi.fn()
    let navigationPromise: Promise<void> = Promise.resolve()
    act(() => {
      navigationPromise = navigateAfterNotificationRead(
        result.current.markRead,
        "1",
        "/news/from-account-a",
        navigate
      )
    })
    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledWith("1"))

    act(() => {
      useAuthStore.setState({
        user: { id: "notifications-account-B" } as UserState,
        loading: false,
      })
    })
    await act(async () => {
      resolveRead()
      await navigationPromise.catch(() => undefined)
    })

    await expect(navigationPromise).rejects.toThrow("account changed")
    expect(navigate).not.toHaveBeenCalled()
    expect(result.current.mutationFailures).toHaveLength(0)
  })

  it("navigates after the API succeeds without waiting for its background refetch", async () => {
    let listRequests = 0
    let resolveRefetch!: (response: NotificationsListResult) => void
    const refetchGate = new Promise<NotificationsListResult>((resolve) => {
      resolveRefetch = resolve
    })
    vi.mocked(fetchNotificationsList).mockImplementation(() => {
      listRequests += 1
      return listRequests === 1 ? Promise.resolve(listResult([entry("1")])) : refetchGate
    })
    vi.mocked(markNotificationRead).mockResolvedValue(undefined as never)
    useAuthStore.setState({
      user: { id: "notifications-account-A" } as UserState,
      loading: false,
    })
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    const navigate = vi.fn()
    let navigationPromise: Promise<void> = Promise.resolve()
    act(() => {
      navigationPromise = navigateAfterNotificationRead(
        result.current.markRead,
        "1",
        "/news/from-account-a",
        navigate
      )
    })
    await waitFor(() => expect(listRequests).toBe(2))
    await expect(navigationPromise).resolves.toBeUndefined()
    expect(navigate).toHaveBeenCalledWith("/news/from-account-a")

    act(() => {
      useAuthStore.setState({
        user: { id: "notifications-account-B" } as UserState,
        loading: false,
      })
    })
    await act(async () => {
      resolveRefetch(listResult([entry("1", { read: true })]))
    })

    expect(navigate).toHaveBeenCalledOnce()
  })

  it("rejects a stale same-target retry after a newer attempt starts", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    let resolveRetry!: () => void
    const retryGate = new Promise<void>((resolve) => {
      resolveRetry = resolve
    })
    vi.mocked(markNotificationRead)
      .mockRejectedValueOnce(new Error("request failed"))
      .mockImplementationOnce(() => retryGate as never)
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))
    const staleFailure = result.current.mutationFailures[0]!

    let newerAttempt: Promise<void> = Promise.resolve()
    act(() => {
      newerAttempt = result.current.markRead("1")
    })
    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledTimes(2))
    await expect(result.current.retryMutationFailure(staleFailure)).rejects.toThrow(
      "no longer current"
    )
    expect(markNotificationRead).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveRetry()
      await newerAttempt
    })
  })

  it("does not navigate after an older same-target request is superseded", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const releaseReads: Array<() => void> = []
    vi.mocked(markNotificationRead).mockImplementation(
      () => new Promise<void>((resolve) => releaseReads.push(resolve)) as never
    )
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    const navigate = vi.fn()
    let oldNavigation: Promise<void> = Promise.resolve()
    act(() => {
      oldNavigation = navigateAfterNotificationRead(
        result.current.markRead,
        "1",
        "/news/old-attempt",
        navigate
      )
    })
    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledTimes(1))

    let newAttempt: Promise<void> = Promise.resolve()
    act(() => {
      newAttempt = result.current.markRead("1")
    })
    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledTimes(2))

    await act(async () => {
      releaseReads[0]!()
      await oldNavigation.catch(() => undefined)
    })
    await expect(oldNavigation).rejects.toThrow("no longer current")
    expect(navigate).not.toHaveBeenCalled()

    await act(async () => {
      releaseReads[1]!()
      await newAttempt
    })
  })

  it("suppresses a pending item-read failure after a later mark-all succeeds", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    let rejectRead!: (error: Error) => void
    const readGate = new Promise<void>((_resolve, reject) => {
      rejectRead = reject
    })
    vi.mocked(markNotificationRead).mockImplementationOnce(() => readGate as never)
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    let readPromise: Promise<void> = Promise.resolve()
    act(() => {
      readPromise = result.current.markRead("1")
    })
    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledOnce())

    await act(async () => {
      await result.current.markAll()
    })
    await act(async () => {
      rejectRead(new Error("read request failed late"))
      await readPromise.catch(() => undefined)
    })

    expect(result.current.mutationFailures).toEqual([])
  })

  it("preserves a later item-read failure when an older mark-all succeeds late", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    let resolveMarkAll!: () => void
    const markAllGate = new Promise<void>((resolve) => {
      resolveMarkAll = resolve
    })
    vi.mocked(markAllNotificationsRead).mockImplementationOnce(() => markAllGate as never)
    vi.mocked(markNotificationRead).mockRejectedValueOnce(new Error("newer read failed"))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    let markAllPromise: Promise<void> = Promise.resolve()
    act(() => {
      markAllPromise = result.current.markAll()
    })
    await waitFor(() => expect(markAllNotificationsRead).toHaveBeenCalledOnce())

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    expect(result.current.mutationFailures).toHaveLength(1)

    await act(async () => {
      resolveMarkAll()
      await markAllPromise
    })

    expect(result.current.mutationFailures).toHaveLength(1)
    expect(result.current.mutationFailures[0]).toMatchObject({
      operation: "mark-read",
      notificationId: "1",
    })
  })

  it("suppresses an earlier item-read failure after a later clear succeeds", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    let rejectRead!: (error: Error) => void
    const readGate = new Promise<void>((_resolve, reject) => {
      rejectRead = reject
    })
    vi.mocked(markNotificationRead).mockImplementationOnce(() => readGate as never)
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    let readPromise: Promise<void> = Promise.resolve()
    act(() => {
      readPromise = result.current.markRead("1")
    })
    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledOnce())

    await act(async () => {
      await result.current.clearAll()
    })
    await act(async () => {
      rejectRead(new Error("read request failed late"))
      await readPromise.catch(() => undefined)
    })

    expect(result.current.mutationFailures).toEqual([])
  })

  it("refreshes the list after an older success for the same item and drops the newer failure", async () => {
    let listRequests = 0
    let resolveRefetch!: (response: NotificationsListResult) => void
    const refetchGate = new Promise<NotificationsListResult>((resolve) => {
      resolveRefetch = resolve
    })
    vi.mocked(fetchNotificationsList).mockImplementation(() => {
      listRequests += 1
      return listRequests === 1 ? Promise.resolve(listResult([entry("1")])) : refetchGate
    })
    let resolveOlderRead!: () => void
    const olderReadGate = new Promise<void>((resolve) => {
      resolveOlderRead = resolve
    })
    vi.mocked(markNotificationRead)
      .mockImplementationOnce(() => olderReadGate as never)
      .mockRejectedValueOnce(new Error("latest attempt failed"))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    let olderAttempt: Promise<void> = Promise.resolve()
    act(() => {
      olderAttempt = result.current.markRead("1")
    })
    await waitFor(() => expect(markNotificationRead).toHaveBeenCalledTimes(1))

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    await waitFor(() => expect(result.current.mutationFailures).toHaveLength(1))

    await act(async () => {
      resolveOlderRead()
      await olderAttempt.catch(() => undefined)
    })
    await waitFor(() => expect(listRequests).toBe(2))
    await expect(olderAttempt).rejects.toThrow("no longer current")
    // The item is read on the server, so the failed second attempt says nothing any more.
    expect(result.current.mutationFailures).toHaveLength(0)

    await act(async () => {
      resolveRefetch(listResult([entry("1", { read: true })]))
    })
  })

  it("resets broad-success watermarks when the same account returns in a new revision", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    vi.mocked(markNotificationRead).mockRejectedValueOnce(new Error("new revision failed"))
    useAuthStore.setState({
      user: { id: "notifications-account-A" } as UserState,
      loading: false,
    })
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await act(async () => {
      await result.current.markAll()
    })

    act(() => {
      useAuthStore.setState({
        user: { id: "notifications-account-B" } as UserState,
        loading: false,
      })
      useAuthStore.setState({
        user: { id: "notifications-account-A" } as UserState,
        loading: false,
      })
    })

    await act(async () => {
      await result.current.markRead("1").catch(() => undefined)
    })
    expect(result.current.mutationFailures).toHaveLength(1)
  })

  it.each(["markAll", "clearAll"] as const)(
    "does not keep %s pending when the same account id returns under a new revision",
    async (operation) => {
      vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
      let resolveOperation!: () => void
      const operationGate = new Promise<void>((resolve) => {
        resolveOperation = resolve
      })
      const request = operation === "markAll" ? markAllNotificationsRead : clearNotifications
      vi.mocked(request).mockImplementationOnce(() => operationGate as never)
      useAuthStore.setState({
        user: { id: "notifications-account-A" } as UserState,
        loading: false,
      })
      const { result } = setup()
      await waitFor(() => expect(result.current.isLoading).toBe(false))

      let operationPromise: Promise<void> = Promise.resolve()
      act(() => {
        operationPromise = result.current[operation]()
      })
      await waitFor(() => expect(request).toHaveBeenCalledOnce())

      act(() => {
        useAuthStore.setState({
          user: { id: "notifications-account-B" } as UserState,
          loading: false,
        })
        useAuthStore.setState({
          user: { id: "notifications-account-A" } as UserState,
          loading: false,
        })
      })
      const pendingFlag = operation === "markAll" ? "isMarkingAll" : "isClearing"
      await waitFor(() => expect(result.current[pendingFlag]).toBe(false))

      await act(async () => {
        resolveOperation()
        await operationPromise.catch(() => undefined)
      })
      await expect(operationPromise).rejects.toThrow("account changed")
    }
  )
})

describe("useNotifications — fetchMore", () => {
  it("merges the next page and deduplicates by id", async () => {
    // Cursor-keyed so the result is independent of call count / refetch timing.
    vi.mocked(fetchNotificationsList).mockImplementation((params) =>
      params?.cursor === "c1"
        ? Promise.resolve(
            listResult([entry("2"), entry("3")], {
              has_more: false,
              unread_count: 0,
            })
          )
        : Promise.resolve(
            listResult([entry("1"), entry("2")], {
              has_more: true,
              next_cursor: "c1",
            })
          )
    )
    const { result } = setup()
    await waitFor(() => expect(result.current.data).toHaveLength(2))

    await act(async () => {
      await result.current.fetchMore("c1")
    })

    await waitFor(() => expect(result.current.data.map((i) => i.id)).toEqual(["1", "2", "3"]))
    expect(result.current.hasMore).toBe(false)
    expect(result.current.unreadCount).toBe(0)
    expect(result.current.nextCursor).toBeNull()
    expect(fetchNotificationsList).toHaveBeenLastCalledWith(
      { cursor: "c1" },
      expect.any(AbortSignal)
    )
  })

  it("does not load a later page while the first page is missing", async () => {
    // Initial list rejects, so there is no cursor to continue from: a later page
    // must not be requested with the stale cursor.
    vi.mocked(fetchNotificationsList).mockRejectedValue(new Error("no initial list"))
    const { result } = setup()
    await waitFor(() => expect(result.current.isError).toBe(true))

    await act(async () => {
      await result.current.fetchMore("seed")
    })

    expect(fetchNotificationsList).not.toHaveBeenCalledWith(
      { cursor: "seed" },
      expect.any(AbortSignal)
    )
    expect(result.current.data).toEqual([])
  })

  it("reads a cache without pages as an empty, settled list", async () => {
    const { qc, result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    vi.mocked(fetchNotificationsList).mockClear()

    act(() => {
      qc.setQueryData(["notifications", "list"], { pages: [], pageParams: [] })
    })

    await waitFor(() => expect(result.current.hasMore).toBe(false))
    expect(result.current.data).toEqual([])
    expect(result.current.unreadCount).toBe(0)
    expect(result.current.nextCursor).toBeNull()
  })

  it("reports a failed later-page request and keeps the loaded items", async () => {
    vi.mocked(fetchNotificationsList).mockImplementation((params) =>
      params?.cursor === "c1"
        ? Promise.reject(new Error("page failed"))
        : Promise.resolve(listResult([entry("1")], { has_more: true, next_cursor: "c1" }))
    )
    const { result } = setup()
    await waitFor(() => expect(result.current.data).toHaveLength(1))

    await act(async () => {
      await result.current.fetchMore("c1")
    })

    await waitFor(() => expect(result.current.isFetchMoreError).toBe(true))
    expect(result.current.data.map((i) => i.id)).toEqual(["1"])
  })

  it("is a no-op when called without a cursor", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await result.current.fetchMore()
    })
    await act(async () => {
      await result.current.fetchMore(null)
    })

    expect(fetchNotificationsList).toHaveBeenCalledTimes(1)
    expect(result.current.isFetchingMore).toBe(false)
  })
})

type MessageListener = (event: MessageEvent) => void

function installBroadcastChannel(replacement: unknown): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel")
  Object.defineProperty(globalThis, "BroadcastChannel", {
    value: replacement,
    configurable: true,
    writable: true,
  })
  return () => {
    if (previous) {
      Object.defineProperty(globalThis, "BroadcastChannel", previous)
    } else {
      Reflect.deleteProperty(globalThis, "BroadcastChannel")
    }
  }
}

function createFakeBroadcastChannel() {
  const instances: FakeBroadcastChannel[] = []

  class FakeBroadcastChannel {
    readonly name: string
    closed = false
    readonly postedMessages: unknown[] = []
    private readonly listeners = new Set<MessageListener>()

    constructor(name: string) {
      this.name = name
      instances.push(this)
    }

    addEventListener(type: string, listener: MessageListener) {
      if (type === "message") {
        this.listeners.add(listener)
      }
    }

    removeEventListener(type: string, listener: MessageListener) {
      if (type === "message") {
        this.listeners.delete(listener)
      }
    }

    postMessage(data: unknown) {
      if (this.closed) {
        throw new DOMException("Channel is closed", "InvalidStateError")
      }
      this.postedMessages.push(data)
      const event = new MessageEvent("message", { data })
      for (const peer of instances) {
        if (peer === this || peer.closed || peer.name !== this.name) continue
        for (const listener of peer.listeners) {
          listener(event)
        }
      }
    }

    close() {
      this.closed = true
    }
  }

  return { FakeBroadcastChannel, instances }
}

describe("useNotifications — cross-tab sync channel", () => {
  let restoreBroadcastChannel: (() => void) | null = null

  const useBroadcastChannel = (replacement: unknown) => {
    restoreBroadcastChannel?.()
    restoreBroadcastChannel = installBroadcastChannel(replacement)
  }

  afterEach(() => {
    restoreBroadcastChannel?.()
    restoreBroadcastChannel = null
  })

  it("mounts and runs mutations when BroadcastChannel throws a SecurityError", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const BlockedBroadcastChannel = vi.fn(function () {
      throw new DOMException("blocked", "SecurityError")
    })
    useBroadcastChannel(BlockedBroadcastChannel)

    const { qc, result, unmount } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(BlockedBroadcastChannel).toHaveBeenCalledWith("ecosystem.notifications.sync")
    expect(result.current.data.map((item) => item.id)).toEqual(["1"])

    await act(async () => {
      await expect(result.current.markRead("1")).resolves.toBeUndefined()
    })
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(qc.isFetching()).toBe(0))

    await act(async () => {
      await expect(result.current.markAll()).resolves.toBeUndefined()
    })
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(qc.isFetching()).toBe(0))

    await act(async () => {
      await expect(result.current.clearAll()).resolves.toBeUndefined()
    })
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(4))

    expect(markNotificationRead).toHaveBeenCalledWith("1")
    expect(markAllNotificationsRead).toHaveBeenCalledTimes(1)
    expect(clearNotifications).toHaveBeenCalledTimes(1)
    unmount()
  })

  it("shares one channel per QueryClient without self-echo and closes it after the last unmount", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { FakeBroadcastChannel, instances } = createFakeBroadcastChannel()
    useBroadcastChannel(FakeBroadcastChannel)

    const first = setup()
    const second = renderHook(() => useNotifications(), { wrapper: first.wrapper })
    await waitFor(() => expect(first.result.current.isLoading).toBe(false))
    await waitFor(() => expect(second.result.current.isLoading).toBe(false))

    expect(instances).toHaveLength(1)
    expect(instances[0]!.name).toBe("ecosystem.notifications.sync")

    const invalidateSpy = vi.spyOn(first.qc, "invalidateQueries")
    await act(async () => {
      await first.result.current.markRead("1")
    })

    expect(instances[0]!.postedMessages).toHaveLength(1)
    expect(instances[0]!.postedMessages[0]).toMatchObject({
      type: "notifications-updated",
      operation: "mark-read",
    })
    expect(invalidateSpy).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))

    first.unmount()
    expect(instances[0]!.closed).toBe(false)

    await act(async () => {
      await second.result.current.markAll()
    })
    expect(instances).toHaveLength(1)
    expect(instances[0]!.postedMessages).toHaveLength(2)
    expect(instances[0]!.postedMessages[1]).toMatchObject({
      type: "notifications-updated",
      operation: "mark-all",
    })
    expect(invalidateSpy).toHaveBeenCalledTimes(2)

    second.unmount()
    expect(instances[0]!.closed).toBe(true)
  })

  it("syncs notification updates across hooks on separate QueryClient instances", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { FakeBroadcastChannel, instances } = createFakeBroadcastChannel()
    useBroadcastChannel(FakeBroadcastChannel)

    const first = setup()
    const second = setup()
    await waitFor(() => expect(first.result.current.isLoading).toBe(false))
    await waitFor(() => expect(second.result.current.isLoading).toBe(false))

    expect(instances).toHaveLength(2)

    const sourceInvalidateSpy = vi.spyOn(first.qc, "invalidateQueries")
    const peerInvalidateSpy = vi.spyOn(second.qc, "invalidateQueries")

    await act(async () => {
      await first.result.current.markRead("1")
    })

    expect(sourceInvalidateSpy).toHaveBeenCalledTimes(1)
    expect(peerInvalidateSpy).toHaveBeenCalledTimes(1)
    expect(peerInvalidateSpy).toHaveBeenCalledWith({ queryKey: ["notifications", "list"] })
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(4))

    first.unmount()
    expect(instances.filter((channel) => channel.closed)).toHaveLength(1)

    second.unmount()
    expect(instances.every((channel) => channel.closed)).toBe(true)
  })

  it("mounts and runs mutations when BroadcastChannel is undefined", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    useBroadcastChannel(undefined)

    const { result, unmount } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(async () => {
      await expect(result.current.markRead("1")).resolves.toBeUndefined()
    })
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))
    unmount()
  })

  it("logs and completes markRead when posting to the sync channel throws", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { FakeBroadcastChannel, instances } = createFakeBroadcastChannel()
    useBroadcastChannel(FakeBroadcastChannel)

    const { result, unmount } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    const postError = new DOMException("closed", "InvalidStateError")
    instances[0]!.postMessage = vi.fn(() => {
      throw postError
    })

    await act(async () => {
      await expect(result.current.markRead("1")).resolves.toBeUndefined()
    })
    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))
    expect(logWarning).toHaveBeenCalledWith(
      "Failed to broadcast notification update across tabs",
      postError
    )
    unmount()
  })

  it("logs and swallows errors when closing the sync channel on final unmount throws", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("1")]))
    const { FakeBroadcastChannel, instances } = createFakeBroadcastChannel()
    useBroadcastChannel(FakeBroadcastChannel)

    const { result, unmount } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    const closeError = new Error("close failed")
    instances[0]!.close = vi.fn(() => {
      throw closeError
    })

    expect(() => unmount()).not.toThrow()
    expect(logWarning).toHaveBeenCalledWith("Failed to close notification sync channel", closeError)
  })
})
