// Behavioral tests for refreshing the chat list on each chat visit before settling the unread divider.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatsListResponse, MessagesListResponse } from "@/api/chat"
import { chatsQueryKey } from "@/api/hooks/messenger"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import {
  createControllerHarness,
  makeControllerChat as makeChat,
  makeControllerMessage as makeMessage,
  restoreCurrentBrowserSession,
} from "./messengerControllerTestHelpers"

const mocks = vi.hoisted(() => ({
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getMessages: vi.fn(),
    sendMessage: vi.fn(),
    markRead: vi.fn(),
    createChat: vi.fn(),
    createGroup: vi.fn(),
    renameChat: vi.fn(),
    addParticipant: vi.fn(),
    removeParticipant: vi.fn(),
    forwardMessages: vi.fn(),
    clearChat: vi.fn(),
    deleteChat: vi.fn(),
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
  },
  navigate: vi.fn(),
  paramsRef: { current: {} as { chatId?: string } },
  authUserRef: {
    current: {
      id: "user-1",
      email: "user1@example.com",
      full_name: "User One",
      avatar_url: "/avatar.png",
      is_active: true,
      role: "student",
    } as {
      id: string
      email: string
      full_name: string
      avatar_url: string
      is_active: boolean
      role: string
    } | null,
  },
  sendJoin: vi.fn(),
  sendLeave: vi.fn(),
  apiClient: { get: vi.fn() },
}))

vi.mock("@/api/chat", () => ({
  chatApi: mocks.chatApi,
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => mocks.paramsRef.current,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.authUserRef.current }),
}))

vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    presenceMap: {},
    isConnected: true,
    sendTyping: vi.fn(),
    sendJoin: mocks.sendJoin,
    sendLeave: mocks.sendLeave,
    getTypingUsersForChat: () => [],
    unreadCount: 0,
  }),
}))

vi.mock("@/api/client", () => ({
  default: mocks.apiClient,
}))

import { useMessengerController } from "../useMessengerController"

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 5 * 60_000 },
      mutations: { retry: false },
    },
  })

const createHarness = (queryClient = createQueryClient()) => createControllerHarness(queryClient)

const chatOneMessages = [
  makeMessage("m-0", {
    chat_id: "chat-1",
    sender_id: "peer-chat-1",
    created_at: "2026-01-01T10:00:00Z",
  }),
  makeMessage("m-1", {
    chat_id: "chat-1",
    sender_id: "peer-chat-1",
    created_at: "2026-01-01T10:01:00Z",
  }),
  makeMessage("m-2", {
    chat_id: "chat-1",
    sender_id: "peer-chat-1",
    created_at: "2026-01-01T10:02:00Z",
  }),
]

const chatThreeMessages = [
  makeMessage("c3-0", {
    chat_id: "chat-3",
    sender_id: "peer-chat-3",
    created_at: "2026-01-01T10:00:00Z",
  }),
  makeMessage("c3-1", {
    chat_id: "chat-3",
    sender_id: "peer-chat-3",
    created_at: "2026-01-01T10:01:00Z",
  }),
  makeMessage("c3-2", {
    chat_id: "chat-3",
    sender_id: "peer-chat-3",
    created_at: "2026-01-01T10:02:00Z",
  }),
]

const waitForChatsSettled = async (
  queryClient: QueryClient,
  result: { current: ReturnType<typeof useMessengerController> }
) => {
  await waitFor(() => {
    expect(result.current.chatsFetching).toBe(false)
    expect(queryClient.isMutating()).toBe(0)
    expect(queryClient.getQueryState(chatsQueryKey)?.isInvalidated).toBe(false)
  })
}

beforeEach(async () => {
  vi.clearAllMocks()
  window.localStorage.clear()
  acceptBrowserSessionGeneration()
  await Promise.resolve()
  mocks.paramsRef.current = { chatId: "chat-1" }
  mocks.authUserRef.current = {
    id: "user-1",
    email: "user1@example.com",
    full_name: "User One",
    avatar_url: "/avatar.png",
    is_active: true,
    role: "student",
  }
  mocks.chatApi.getChats.mockResolvedValue({
    items: [makeChat("chat-1", { unread_count: 0 }), makeChat("chat-2", { unread_count: 0 })],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockImplementation((chatId: string) =>
    Promise.resolve(makeChat(chatId, { unread_count: 0 }))
  )
  mocks.chatApi.getMessages.mockImplementation((chatId: string) => {
    if (chatId === "chat-1") {
      return Promise.resolve({
        items: chatOneMessages,
        has_more: false,
        next_cursor: null,
      })
    }
    if (chatId === "chat-3") {
      return Promise.resolve({
        items: chatThreeMessages,
        has_more: false,
        next_cursor: null,
      })
    }
    return Promise.resolve({
      items: [
        makeMessage("c2-0", {
          chat_id: chatId,
          sender_id: `peer-${chatId}`,
          created_at: "2026-01-01T10:00:00Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })
  })
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  restoreCurrentBrowserSession()
  await Promise.resolve()
})

describe("useMessengerController — per-visit chat list refresh", () => {
  it("refetches the chat list and holds the unread divider when returning to a chat while the list cache is fresh", async () => {
    const { queryClient, HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-1")
      expect(result.current.unreadDividerPending).toBe(false)
      expect(result.current.messages.map((item) => item.id)).toEqual(["m-0", "m-1", "m-2"])
    })
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    await waitForChatsSettled(queryClient, result)

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-2")
      expect(result.current.unreadDividerPending).toBe(false)
    })
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-2"))
    await waitForChatsSettled(queryClient, result)

    const revisitDeferred = createDeferred<ChatsListResponse>()
    mocks.chatApi.getChats.mockClear()
    mocks.chatApi.markRead.mockClear()
    mocks.chatApi.getChats.mockImplementationOnce(() => revisitDeferred.promise)

    mocks.paramsRef.current = { chatId: "chat-1" }
    rerender()

    await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1))
    expect(result.current.unreadDividerPending).toBe(true)
    expect(result.current.firstUnreadMessageId).toBeNull()
    expect(mocks.chatApi.markRead).not.toHaveBeenCalled()

    await act(async () => {
      revisitDeferred.resolve({
        items: [makeChat("chat-1", { unread_count: 2 }), makeChat("chat-2", { unread_count: 0 })],
        has_more: false,
        next_cursor: null,
      })
    })

    await waitFor(() => expect(result.current.unreadDividerPending).toBe(false))
    expect(result.current.firstUnreadMessageId).toBe("m-1")
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1)
    await waitForChatsSettled(queryClient, result)
  })

  it("refetches the chat list and holds the unread divider when returning through the chat list view", async () => {
    const { queryClient, HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-1")
      expect(result.current.unreadDividerPending).toBe(false)
    })
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    await waitForChatsSettled(queryClient, result)

    mocks.paramsRef.current = {}
    rerender()
    await waitFor(() => expect(result.current.selectedChatId).toBeNull())
    await waitForChatsSettled(queryClient, result)

    const returnDeferred = createDeferred<ChatsListResponse>()
    mocks.chatApi.getChats.mockClear()
    mocks.chatApi.markRead.mockClear()
    mocks.chatApi.getChats.mockImplementationOnce(() => returnDeferred.promise)

    mocks.paramsRef.current = { chatId: "chat-1" }
    rerender()

    await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1))
    expect(result.current.unreadDividerPending).toBe(true)
    expect(result.current.firstUnreadMessageId).toBeNull()
    expect(mocks.chatApi.markRead).not.toHaveBeenCalled()

    await act(async () => {
      returnDeferred.resolve({
        items: [makeChat("chat-1", { unread_count: 1 }), makeChat("chat-2", { unread_count: 0 })],
        has_more: false,
        next_cursor: null,
      })
    })

    await waitFor(() => expect(result.current.unreadDividerPending).toBe(false))
    expect(result.current.firstUnreadMessageId).toBe("m-2")
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1)
    await waitForChatsSettled(queryClient, result)
  })

  it("ignores a late chat list response from an earlier visit during rapid chat switches", async () => {
    const baseChatsResponse: ChatsListResponse = {
      items: [
        makeChat("chat-1", { unread_count: 0 }),
        makeChat("chat-2", { unread_count: 0 }),
        makeChat("chat-3", { unread_count: 0 }),
      ],
      has_more: false,
      next_cursor: null,
    }
    mocks.chatApi.getChats.mockResolvedValue(baseChatsResponse)

    const { queryClient, HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-1")
      expect(result.current.unreadDividerPending).toBe(false)
    })
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    await waitForChatsSettled(queryClient, result)

    // Preload chat-3 history so only the visit chat-list request gates its divider.
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-3"], {
      items: chatThreeMessages,
      has_more: false,
      next_cursor: null,
    })

    const firstVisitDeferred = createDeferred<ChatsListResponse>()
    const secondVisitDeferred = createDeferred<ChatsListResponse>()
    let visitCallCount = 0
    mocks.chatApi.getChats.mockClear()
    mocks.chatApi.markRead.mockClear()
    mocks.chatApi.getChats.mockImplementation(() => {
      visitCallCount += 1
      if (visitCallCount === 1) return firstVisitDeferred.promise
      if (visitCallCount === 2) return secondVisitDeferred.promise
      return Promise.resolve(baseChatsResponse)
    })

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1))

    mocks.paramsRef.current = { chatId: "chat-3" }
    rerender()
    await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(2))
    expect(result.current.unreadDividerPending).toBe(true)

    // Resolving chat-2's stale request must not settle chat-3's divider.
    await act(async () => {
      firstVisitDeferred.resolve(baseChatsResponse)
      await Promise.resolve()
    })
    expect(result.current.unreadDividerPending).toBe(true)
    expect(result.current.firstUnreadMessageId).toBeNull()
    expect(mocks.chatApi.markRead).not.toHaveBeenCalled()

    // Resolving chat-3's own request settles the divider accurately.
    await act(async () => {
      secondVisitDeferred.resolve({
        items: [
          makeChat("chat-1", { unread_count: 0 }),
          makeChat("chat-2", { unread_count: 0 }),
          makeChat("chat-3", { unread_count: 2 }),
        ],
        has_more: false,
        next_cursor: null,
      })
    })

    await waitFor(() => expect(result.current.unreadDividerPending).toBe(false))
    expect(result.current.firstUnreadMessageId).toBe("c3-1")
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-3"))
    expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1)
    await waitForChatsSettled(queryClient, result)
  })

  it("marks a new peer message read while a later chat list refetch is in flight", async () => {
    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-1")
      expect(result.current.unreadDividerPending).toBe(false)
    })
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    await waitForChatsSettled(queryClient, result)

    const refetchDeferred = createDeferred<ChatsListResponse>()
    mocks.chatApi.getChats.mockImplementationOnce(() => refetchDeferred.promise)
    mocks.chatApi.markRead.mockClear()

    act(() => {
      void result.current.refetchChats()
    })
    await waitFor(() => expect(result.current.chatsFetching).toBe(true))

    act(() => {
      queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], (current) => ({
        items: [
          ...(current?.items ?? []),
          makeMessage("m-3", {
            chat_id: "chat-1",
            sender_id: "peer-1",
            created_at: "2026-01-01T10:05:00Z",
          }),
        ],
        has_more: false,
        next_cursor: null,
      }))
    })

    expect(result.current.chatsFetching).toBe(true)
    expect(result.current.unreadDividerPending).toBe(false)
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1)

    await act(async () => {
      refetchDeferred.resolve({
        items: [makeChat("chat-1", { unread_count: 0 }), makeChat("chat-2", { unread_count: 0 })],
        has_more: false,
        next_cursor: null,
      })
    })
    await waitForChatsSettled(queryClient, result)
  })
})
