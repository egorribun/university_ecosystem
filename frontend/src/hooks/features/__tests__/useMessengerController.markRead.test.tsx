// Behavioral tests for useMessengerController mark-read timing and window handling.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message, MessagesListResponse } from "@/api/chat"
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

const setVisibilityState = (value: DocumentVisibilityState) => {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value,
  })
}

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })

const createHarness = (queryClient = createQueryClient()) => createControllerHarness(queryClient)

const timestampForIndex = (index: number) =>
  new Date(Date.parse("2026-01-01T10:00:00Z") + index * 60_000).toISOString()

const buildPeerMessages = (count: number, chatId = "chat-1"): Message[] =>
  Array.from({ length: count }, (_, idx) => {
    const number = idx + 1
    return makeMessage(`m-${number}`, {
      chat_id: chatId,
      sender_id: `peer-${chatId}`,
      content: `peer message ${number}`,
      created_at: timestampForIndex(number),
    })
  })

const waitForInitialReadToSettle = async (
  queryClient: QueryClient,
  result: { current: ReturnType<typeof useMessengerController> }
) => {
  await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
  await waitFor(() => {
    expect(queryClient.isMutating()).toBe(0)
    expect(result.current.chatsFetching).toBe(false)
    expect(queryClient.getQueryState(chatsQueryKey)?.isInvalidated).toBe(false)
  })
  mocks.chatApi.markRead.mockClear()
}

beforeEach(async () => {
  vi.clearAllMocks()
  setVisibilityState("visible")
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
    items: [makeChat("chat-1", { unread_count: 0 })],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockResolvedValue(makeChat("chat-1", { unread_count: 0 }))
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  setVisibilityState("visible")
  restoreCurrentBrowserSession()
  await Promise.resolve()
})

describe("useMessengerController — mark-read visibility and full-window arrivals", () => {
  it("defers mark-read while the tab is hidden and sends it once on becoming visible", async () => {
    setVisibilityState("hidden")
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1", { unread_count: 1 })],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: buildPeerMessages(1),
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-1")
      expect(result.current.messages).toHaveLength(1)
      expect(result.current.unreadDividerPending).toBe(false)
      expect(result.current.chatsFetching).toBe(false)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.chatApi.markRead).not.toHaveBeenCalled()

    setVisibilityState("visible")
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })

    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1)
  })

  it("calls mark-read when a new peer message arrives in a full 200-message window", async () => {
    const initialItems = buildPeerMessages(200)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: initialItems,
      has_more: true,
      next_cursor: "cursor-older",
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(200))
    await waitForInitialReadToSettle(queryClient, result)

    const nextItems = [
      ...initialItems.slice(1),
      makeMessage("m-201", {
        chat_id: "chat-1",
        sender_id: "peer-chat-1",
        content: "latest peer message",
        created_at: timestampForIndex(201),
      }),
    ]
    expect(nextItems).toHaveLength(200)

    act(() => {
      queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
        items: nextItems,
        has_more: true,
        next_cursor: "cursor-older",
      })
    })

    await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe("m-201"))
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1)
  })

  it("does not call mark-read when the newest peer message is edited in place", async () => {
    const initialItems = buildPeerMessages(200)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: initialItems,
      has_more: true,
      next_cursor: "cursor-older",
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(200))
    await waitForInitialReadToSettle(queryClient, result)

    const editedItems = initialItems.map((item) =>
      item.id === "m-200"
        ? {
            ...item,
            content: "edited peer message",
            edited_at: timestampForIndex(205),
          }
        : item
    )
    expect(editedItems).toHaveLength(200)

    act(() => {
      queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
        items: editedItems,
        has_more: true,
        next_cursor: "cursor-older",
      })
    })

    await waitFor(() => expect(result.current.messages.at(-1)?.text).toBe("edited peer message"))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.chatApi.markRead).not.toHaveBeenCalled()
  })

  it("does not call mark-read when an own message replaces the oldest row in a full 200-message window", async () => {
    const initialItems = buildPeerMessages(200)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: initialItems,
      has_more: true,
      next_cursor: "cursor-older",
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(200))
    await waitForInitialReadToSettle(queryClient, result)

    const nextItems = [
      ...initialItems.slice(1),
      makeMessage("m-201", {
        chat_id: "chat-1",
        sender_id: "user-1",
        content: "own follow-up message",
        created_at: timestampForIndex(201),
      }),
    ]
    expect(nextItems).toHaveLength(200)

    act(() => {
      queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
        items: nextItems,
        has_more: true,
        next_cursor: "cursor-older",
      })
    })

    await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe("m-201"))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.chatApi.markRead).not.toHaveBeenCalled()
  })

  it("does not call mark-read when the message list is cleared to empty", async () => {
    mocks.chatApi.getMessages.mockResolvedValue({
      items: buildPeerMessages(3),
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(3))
    await waitForInitialReadToSettle(queryClient, result)

    act(() => {
      queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
        items: [],
        has_more: false,
        next_cursor: null,
      })
    })

    await waitFor(() => expect(result.current.messages).toHaveLength(0))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.chatApi.markRead).not.toHaveBeenCalled()
  })
})
