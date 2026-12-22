type _MockedModuleType1 = typeof import("@/api/generated")
type _MockedModuleType2 = typeof import("@/api/notifications")
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import type { NotificationEntry, NotificationsListResult } from "@/api/notifications"
import {
  onChatReadRequested,
  publishReadingChat,
  reportMarkReadFailed,
  reportMarkReadSucceeded,
} from "../chatReading"
import { NOTIFICATIONS_QUERY_KEY, useNotifications } from "../useNotifications"

/**
 * A message this tab is already showing must not light up the bell. The bell
 * hides the unread entries of the chat being read and asks the messenger to
 * mark that chat read; the server's state stays the truth, so a failed
 * mark-read shows the entries unread again.
 */

const { generatedCheckSchedule } = vi.hoisted(() => ({ generatedCheckSchedule: vi.fn() }))

vi.mock("@/api/generated", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType1>()),
  checkScheduleAndGenerateApiV1NotificationsCheckSchedulePost: generatedCheckSchedule,
}))
vi.mock("@/api/notifications", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType2>()),
  fetchNotificationsList: vi.fn(),
}))

import { fetchNotificationsList } from "@/api/notifications"

const CHAT = "018f10c0-0000-7000-8000-00000000c001"
const OTHER_CHAT = "018f10c0-0000-7000-8000-00000000c002"

const entry = (id: string, over: Partial<NotificationEntry> = {}): NotificationEntry => ({
  id,
  title: `Notification ${id}`,
  body: null,
  title_en: null,
  body_en: null,
  type: "chat.message",
  url: `/messenger/${CHAT}`,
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
  const seenUnreadCounts: number[] = []
  const rendered = renderHook(
    () => {
      const notifications = useNotifications()
      seenUnreadCounts.push(notifications.unreadCount)
      return notifications
    },
    { wrapper }
  )
  return { qc, seenUnreadCounts, ...rendered }
}

beforeEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
  vi.clearAllMocks()
  useAuthStore.setState({
    user: { id: "notifications-test-user" } as UserState,
    loading: false,
  })
  generatedCheckSchedule.mockResolvedValue({
    data: { items: [], unread_count: 0, has_more: false, next_cursor: null },
    status: 200,
    statusText: "OK",
    headers: {},
    config: { headers: {} },
    request: {},
    error: undefined,
  })
})

afterEach(() => {
  act(() => publishReadingChat(null))
})

describe("useNotifications — the chat being read in this tab", () => {
  it("does not count or show as unread the entries of the chat being read", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(
      listResult([
        entry("a"),
        entry("b", { type: "chat.reply" }),
        entry("other-chat", { url: `/messenger/${OTHER_CHAT}` }),
        entry("schedule", { type: "schedule.changed", url: `/messenger/${CHAT}` }),
        entry("untyped", { type: null }),
        entry("already-read", { read: true }),
        entry("no-link", { url: null }),
      ])
    )
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.unreadCount).toBe(6)

    act(() => publishReadingChat(CHAT))

    expect(result.current.unreadCount).toBe(4)
    const readState = Object.fromEntries(result.current.data.map((item) => [item.id, item.read]))
    expect(readState).toEqual({
      a: true,
      b: true,
      "other-chat": false,
      schedule: false,
      untyped: false,
      "already-read": true,
      "no-link": false,
    })
  })

  it("leaves the list untouched when no chat is being read", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("a")]))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(result.current.unreadCount).toBe(1)
    expect(result.current.data[0]!.read).toBe(false)
  })

  it("never subtracts below zero", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(
      listResult([entry("a"), entry("b")], { unread_count: 1 })
    )
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    act(() => publishReadingChat(CHAT))

    expect(result.current.unreadCount).toBe(0)
  })

  it("shows the entries as unread again when the chat's mark-read fails, and hides them after one succeeds", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("a")]))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    act(() => publishReadingChat(CHAT))
    expect(result.current.unreadCount).toBe(0)

    act(() => reportMarkReadFailed(CHAT))
    expect(result.current.unreadCount).toBe(1)
    expect(result.current.data[0]!.read).toBe(false)

    act(() => reportMarkReadSucceeded(CHAT))
    expect(result.current.unreadCount).toBe(0)
  })

  it("asks the messenger to mark the chat read for each unread entry it has not asked about", async () => {
    const requested = vi.fn()
    const stop = onChatReadRequested(requested)
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("a")]))
    const { result, qc } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(requested).not.toHaveBeenCalled()

    act(() => publishReadingChat(CHAT))
    expect(requested).toHaveBeenCalledTimes(1)
    expect(requested).toHaveBeenCalledWith(CHAT)

    // The same entry arriving again, or the messenger failing, is not asked about again.
    await act(async () => {
      await qc.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
    })
    act(() => reportMarkReadFailed(CHAT))
    expect(requested).toHaveBeenCalledTimes(1)

    // A new entry is.
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("a"), entry("b")]))
    await act(async () => {
      await qc.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
    })
    await waitFor(() => expect(requested).toHaveBeenCalledTimes(2))
    stop()
  })

  it("asks nothing for entries of other chats or when nothing is unread", async () => {
    const requested = vi.fn()
    const stop = onChatReadRequested(requested)
    vi.mocked(fetchNotificationsList).mockResolvedValue(
      listResult([
        entry("other", { url: `/messenger/${OTHER_CHAT}` }),
        entry("read", { read: true }),
      ])
    )
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    act(() => publishReadingChat(CHAT))

    expect(requested).not.toHaveBeenCalled()
    stop()
  })

  it("keeps the counter dark while a mark-read that missed the entry is repeated, and ends read", async () => {
    // The first mark-read ran before the entry was committed, so it found
    // nothing. The entry then reaches the list unread. The bell must not
    // light up, and the repeated mark-read now finds it.
    let serverEntries = [entry("late")]
    vi.mocked(fetchNotificationsList).mockImplementation(async () => listResult(serverEntries))
    const { result, qc, seenUnreadCounts } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    seenUnreadCounts.length = 0
    const stop = onChatReadRequested(() => {
      serverEntries = serverEntries.map((item) => ({ ...item, read: true }))
      reportMarkReadSucceeded(CHAT)
      void qc.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
    })

    act(() => publishReadingChat(CHAT))
    await waitFor(() => expect(result.current.data[0]!.read).toBe(true))
    await act(async () => {
      await qc.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
    })

    expect(Math.max(...seenUnreadCounts)).toBe(0)
    expect(result.current.unreadCount).toBe(0)
    expect(serverEntries.every((item) => item.read)).toBe(true)
    stop()
  })

  it("does not mistake a link to a chat named null for the chat being read when none is open", async () => {
    const requested = vi.fn()
    const stop = onChatReadRequested(requested)
    vi.mocked(fetchNotificationsList).mockResolvedValue(
      listResult([entry("literal-null", { url: "/messenger/null" })])
    )
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(result.current.unreadCount).toBe(1)
    expect(result.current.data[0]!.read).toBe(false)
    expect(requested).not.toHaveBeenCalled()
    stop()
  })

  it("hands out the loaded list itself while no entry has to be hidden", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("a")]))
    const { result, rerender } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    const loaded = result.current.data

    rerender()

    expect(result.current.data).toBe(loaded)
  })

  it("lights the counter for an entry of a chat that is not being read", async () => {
    vi.mocked(fetchNotificationsList).mockResolvedValue(listResult([entry("a")]))
    const { result } = setup()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    act(() => publishReadingChat(OTHER_CHAT))

    expect(result.current.unreadCount).toBe(1)
    expect(result.current.data[0]!.read).toBe(false)
  })
})
