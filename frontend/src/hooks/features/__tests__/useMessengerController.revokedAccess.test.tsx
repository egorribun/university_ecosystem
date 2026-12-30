import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AxiosError, type AxiosResponse } from "axios"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, Message, MessagesListResponse } from "@/api/chat"
import { useMessengerController } from "../useMessengerController"
import { announceRoomRevocation } from "@/hooks/roomRevocation"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"

const mocks = vi.hoisted(() => ({
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getCurrentChat: vi.fn(),
    getMessages: vi.fn(),
    markRead: vi.fn(),
  },
  navigate: vi.fn(),
  messenger: {
    presenceMap: {},
    isConnected: true,
    sendJoin: vi.fn(),
    sendLeave: vi.fn(),
  },
  user: { id: "current-user", full_name: "Current User", role: "student" } as {
    id: string
    full_name: string
    role: string
  } | null,
}))

vi.mock("@/api/chat", () => ({ chatApi: mocks.chatApi }))
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ chatId: "chat-1" }),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: mocks.user }) }))
vi.mock("@/contexts/MessengerContext", () => ({ useMessenger: () => mocks.messenger }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/api/client", () => ({ default: { get: vi.fn() } }))

const cachedChat = {
  id: "chat-1",
  chat_type: "group",
  name: "Removed from this group",
  created_by: "owner",
  participants: [
    { id: "current-user", full_name: "Current User" },
    { id: "owner", full_name: "Owner" },
  ],
} as unknown as Chat
const cachedMessage: Message = {
  id: "secret-1",
  chat_id: "chat-1",
  sender_id: "owner",
  content: "history the removed member saw earlier",
  created_at: "2026-11-09T10:00:00Z",
  read_status: true,
  attachments: [],
}
const cachedPage: MessagesListResponse = {
  items: [cachedMessage],
  has_more: false,
  next_cursor: null,
}

function httpError(status: number): AxiosError {
  return new AxiosError("request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
  } as AxiosResponse)
}

let queryClient: QueryClient

// Restore the cache a reload brings back from IndexedDB, then answer as the server does.
function renderRestored(status: number, ageMs = 60 * 60_000) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  // Restored data carries its original age, so it is stale and the hook refetches it.
  const restoredAt = Date.now() - ageMs
  queryClient.setQueryData(["chats", "chat-1"], cachedChat, { updatedAt: restoredAt })
  queryClient.setQueryData(["messages", "chat-1"], cachedPage, { updatedAt: restoredAt })
  mocks.chatApi.getChat.mockRejectedValue(httpError(status))
  mocks.chatApi.getMessages.mockRejectedValue(httpError(status))
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return renderHook(() => useMessengerController(), { wrapper: Wrapper })
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.user = { id: "current-user", full_name: "Current User", role: "student" }
  mocks.chatApi.getChats.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  mocks.chatApi.getCurrentChat.mockResolvedValue(cachedChat)
  mocks.chatApi.markRead.mockResolvedValue({ success: true })
})

afterEach(() => {
  queryClient.clear()
})

describe("a chat the server no longer shows to this user", () => {
  it.each([403, 404])("drops the restored chat and history on %i", async (status) => {
    const { result, unmount } = renderRestored(status)

    await waitFor(() => expect(queryClient.getQueryData(["chats", "chat-1"])).toBeNull())
    await waitFor(() => expect(result.current.messages).toEqual([]))
    expect(result.current.activeChat).toBeNull()
    expect(mocks.chatApi.getChat).toHaveBeenCalled()
    expect(mocks.chatApi.getMessages).toHaveBeenCalled()
    expect(queryClient.getQueryData(["chats", "chat-1"])).toBeNull()
    expect(queryClient.getQueryData(["messages", "chat-1"])).toEqual({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    expect(result.current.messagesError).toBe(false)
    unmount()
  })

  it("drops a restored chat that is still fresh when the server list lacks it", async () => {
    // A reload seconds after removal restores data younger than the stale time.
    const { result, unmount } = renderRestored(403, 0)

    await waitFor(() => expect(queryClient.getQueryData(["chats", "chat-1"])).toBeNull())
    await waitFor(() => expect(result.current.messages).toEqual([]))
    expect(result.current.activeChat).toBeNull()
    expect(mocks.chatApi.getChat).toHaveBeenCalled()
    unmount()
  })

  it("keeps the cached chat for offline reading when the server fails", async () => {
    const { result, unmount } = renderRestored(503)

    await waitFor(() => expect(result.current.messagesError).toBe(true))
    expect(result.current.activeChat?.id).toBe("chat-1")
    expect(result.current.messages.map(({ id }) => id)).toEqual(["secret-1"])
    expect(queryClient.getQueryData(["messages", "chat-1"])).toEqual(cachedPage)
    unmount()
  })

  it("verifies a room revocation without cached reads and closes the chat on 404", async () => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const restoredAt = Date.now() - 60 * 60_000
    queryClient.setQueryData(["chats", "chat-1"], cachedChat, { updatedAt: restoredAt })
    queryClient.setQueryData(["messages", "chat-1"], cachedPage, { updatedAt: restoredAt })
    mocks.chatApi.getChat.mockResolvedValue(cachedChat)
    mocks.chatApi.getMessages.mockResolvedValue(cachedPage)
    mocks.chatApi.getCurrentChat.mockRejectedValue(httpError(404))
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(() => useMessengerController(), { wrapper: Wrapper })

    await waitFor(() => expect(mocks.chatApi.getChat).toHaveBeenCalled())
    await waitFor(() => expect(mocks.chatApi.getMessages).toHaveBeenCalled())
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
    act(() => {
      announceRoomRevocation("chat-1")
    })

    await waitFor(() => {
      expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledWith("chat-1")
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", ignoreBlocker: true })
      expect(queryClient.getQueryData(["messages", "chat-1"])).toBeUndefined()
      expect(queryClient.getQueryData(["chats", "chat-1"])).toBeUndefined()
    })
    unmount()
  })

  it("ignores a room revocation 404 after the account changes on the same chat route", async () => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    let rejectCurrentChat!: (reason: unknown) => void
    const currentChatPromise = new Promise<Chat>((_resolve, reject) => {
      rejectCurrentChat = reject
    })
    const restoredAt = Date.now() - 60 * 60_000
    queryClient.setQueryData(["chats", "chat-1"], cachedChat, { updatedAt: restoredAt })
    queryClient.setQueryData(["messages", "chat-1"], cachedPage, { updatedAt: restoredAt })
    mocks.chatApi.getChat.mockResolvedValue(cachedChat)
    mocks.chatApi.getMessages.mockResolvedValue(cachedPage)
    mocks.chatApi.getCurrentChat.mockReturnValue(currentChatPromise)
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, rerender, unmount } = renderHook(() => useMessengerController(), {
      wrapper: Wrapper,
    })

    await waitFor(() => expect(mocks.chatApi.getChat).toHaveBeenCalled())
    await waitFor(() => expect(mocks.chatApi.getMessages).toHaveBeenCalled())
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    act(() => {
      announceRoomRevocation("chat-1")
    })
    expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledWith("chat-1")

    const nextAccountChat: Chat = { ...cachedChat, name: "Next account group" }
    const nextAccountPage: MessagesListResponse = {
      items: [{ ...cachedMessage, id: "next-1", content: "history for the next account" }],
      has_more: false,
      next_cursor: null,
    }
    mocks.user = { id: "next-user", full_name: "Next User", role: "student" }
    mocks.chatApi.getChat.mockResolvedValue(nextAccountChat)
    mocks.chatApi.getMessages.mockResolvedValue(nextAccountPage)
    act(() => {
      invalidateSessionEpoch()
      rerender()
    })
    await waitFor(() => expect(result.current.currentUserId).toBe("next-user"))
    act(() => {
      queryClient.setQueryData(["chats", "chat-1"], nextAccountChat)
      queryClient.setQueryData(["messages", "chat-1"], nextAccountPage)
    })

    const removeQueriesSpy = vi.spyOn(queryClient, "removeQueries")
    await act(async () => {
      rejectCurrentChat(httpError(404))
      await currentChatPromise.catch(() => undefined)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(removeQueriesSpy).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(["messages", "chat-1"])).toEqual(nextAccountPage)
    expect(queryClient.getQueryData(["chats", "chat-1"])).toEqual(nextAccountChat)
    unmount()
  })

  it("ignores a room revocation while signed out even with a selected chat", async () => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    mocks.user = null
    const restoredAt = Date.now() - 60 * 60_000
    queryClient.setQueryData(["chats", "chat-1"], cachedChat, { updatedAt: restoredAt })
    queryClient.setQueryData(["messages", "chat-1"], cachedPage, { updatedAt: restoredAt })
    mocks.chatApi.getChat.mockResolvedValue(cachedChat)
    mocks.chatApi.getMessages.mockResolvedValue(cachedPage)
    mocks.chatApi.getCurrentChat.mockRejectedValue(httpError(404))
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(() => useMessengerController(), { wrapper: Wrapper })

    await waitFor(() => expect(mocks.chatApi.getChat).toHaveBeenCalled())
    await waitFor(() => expect(mocks.chatApi.getMessages).toHaveBeenCalled())
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))
    expect(result.current.selectedChatId).toBe("chat-1")
    expect(result.current.currentUserId).toBeUndefined()

    act(() => {
      announceRoomRevocation("chat-1")
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.chatApi.getCurrentChat).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(["messages", "chat-1"])).toEqual(cachedPage)
    expect(queryClient.getQueryData(["chats", "chat-1"])).toEqual(cachedChat)
    unmount()
  })
})

describe("group read receipt merging", () => {
  it.each([
    [
      "keeps a newer sub-millisecond read receipt from the chat detail",
      "2026-12-01T12:00:00.000100Z",
      "2026-12-01T12:00:00.000500Z",
      "2026-12-01T12:00:00.000500Z",
    ],
    [
      "replaces an unparseable read receipt with a valid timestamp from the chat detail",
      "not-a-timestamp",
      "2026-12-01T12:00:00.000000Z",
      "2026-12-01T12:00:00.000000Z",
    ],
  ])("%s", async (_label, listReadAt, detailReadAt, expectedReadAt) => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const listChat: Chat = {
      ...cachedChat,
      read_receipts: [{ user_id: "owner", last_read_at: listReadAt }],
    }
    const detailChat: Chat = {
      ...cachedChat,
      read_receipts: [{ user_id: "owner", last_read_at: detailReadAt }],
    }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(detailChat)
    mocks.chatApi.getMessages.mockResolvedValue(cachedPage)
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(() => useMessengerController(), { wrapper: Wrapper })

    await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalled())
    await waitFor(() =>
      expect(mocks.chatApi.getChat).toHaveBeenCalledWith("chat-1", expect.any(AbortSignal))
    )
    await waitFor(() =>
      expect(result.current.activeChat?.read_receipts).toEqual([
        { user_id: "owner", last_read_at: expectedReadAt },
      ])
    )
    unmount()
  })
})
