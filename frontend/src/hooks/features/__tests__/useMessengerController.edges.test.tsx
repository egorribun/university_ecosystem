// Edge-case behavioral tests for useMessengerController timestamp merging,
// older-history guards, group metadata fallback, receipt validation, and clear-chat state.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, ChatMaintenanceResult, MessagesListResponse, PresenceStatus } from "@/api/chat"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import {
  createControllerHarness,
  makeControllerChat as makeChat,
  makeControllerMessage as makeMessage,
} from "./messengerControllerTestHelpers"

type MockAuthUser = {
  id: string
  email: string
  full_name: string | null
  avatar_url: string | null
  is_active: boolean
  role: string
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

const createDeferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const mocks = vi.hoisted(() => ({
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getCurrentChat: vi.fn(),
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
    } as MockAuthUser | null,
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

const activeClients: QueryClient[] = []

const createQueryClient = () => {
  const client = new QueryClient()
  activeClients.push(client)
  return client
}

const createHarness = (queryClient = createQueryClient()) => createControllerHarness(queryClient)

const makeGroupChat = (
  id: string,
  participantIds: readonly string[],
  overrides: Partial<Chat> = {}
): Chat => ({
  id,
  chat_type: "group",
  name: `Group ${id}`,
  created_by: "user-1",
  participants: participantIds.map((pid) => ({
    id: pid,
    email: `${pid}@example.com`,
    full_name: `Member ${pid}`,
    avatar_url: null,
    is_active: true,
  })),
  unread_count: 0,
  created_at: "2026-01-01T10:00:00Z",
  updated_at: "2026-01-01T10:00:00Z",
  ...overrides,
})

const clearedResult = (chatId: string): ChatMaintenanceResult => ({
  chat_id: chatId,
  status: "cleared",
  deleted_messages: 0,
  deleted_attachments: 0,
})

beforeEach(async () => {
  vi.clearAllMocks()
  window.localStorage.clear()
  acceptBrowserSessionGeneration()
  await Promise.resolve()
  mocks.paramsRef.current = {}
  mocks.authUserRef.current = {
    id: "user-1",
    email: "user1@example.com",
    full_name: "User One",
    avatar_url: "/avatar.png",
    is_active: true,
    role: "student",
  }
  mocks.chatApi.getChats.mockReset().mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockReset().mockResolvedValue(makeChat("chat-1"))
  mocks.chatApi.getCurrentChat.mockReset().mockResolvedValue(makeChat("chat-1"))
  mocks.chatApi.getMessages.mockReset().mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.clearChat.mockReset()
  mocks.chatApi.markRead.mockReset().mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  while (activeClients.length > 0) {
    activeClients.pop()?.clear()
  }
  await Promise.resolve()
})

describe("useMessengerController — timestamp merging edges", () => {
  it("replaces an invalid live read_at with a valid pre-1970 fetched read_at on refetch", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-1", {
          read_status: true,
          read_at: "not-a-date",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages[0]?.readAt).toBe("not-a-date")
      expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus).toBe("idle")
    })

    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-1", {
          read_status: true,
          read_at: "1969-12-31T23:59:59.000Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    await act(async () => {
      await result.current.refetchMessages()
    })

    await waitFor(() => {
      expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(2)
      expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus).toBe("idle")
      expect(result.current.messages[0]?.readAt).toBe("1969-12-31T23:59:59.000Z")
    })
  })

  it("keeps a valid pre-1970 live read_at when refetch returns an invalid read_at", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-1", {
          read_status: true,
          read_at: "1969-12-31T23:59:59.000Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages[0]?.readAt).toBe("1969-12-31T23:59:59.000Z")
      expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus).toBe("idle")
    })

    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-1", {
          read_status: true,
          read_at: "not-a-date",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    await act(async () => {
      await result.current.refetchMessages()
    })

    await waitFor(() => {
      expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(2)
      expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus).toBe("idle")
    })
    expect(result.current.messages[0]?.readAt).toBe("1969-12-31T23:59:59.000Z")
  })

  it("accepts a valid pre-1970 fetched edit when the live message has no edited_at", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [makeMessage("m-1", { content: "original" })],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages[0]?.text).toBe("original")
      expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus).toBe("idle")
    })

    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-1", {
          content: "pre-epoch edit",
          edited_at: "1969-12-31T23:59:59.000Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    await act(async () => {
      await result.current.refetchMessages()
    })

    await waitFor(() => {
      expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(2)
      expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus).toBe("idle")
      expect(result.current.messages[0]?.text).toBe("pre-epoch edit")
      expect(result.current.messages[0]?.editedAt).toBe("1969-12-31T23:59:59.000Z")
    })
  })
})

describe("useMessengerController — older-history guards", () => {
  it("does not load older messages when has_more is false even if next_cursor is present", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [makeMessage("m-1")],
      has_more: false,
      next_cursor: "stale-cursor",
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(1)

    await act(async () => {
      await result.current.handleLoadOlderMessages()
    })

    expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(1)
    expect(mocks.chatApi.getMessages).not.toHaveBeenCalledWith(
      "chat-1",
      "stale-cursor",
      expect.anything(),
      expect.anything()
    )
  })

  it("does not load older messages when there is no authenticated user even if has_more and cursor are present", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.authUserRef.current = null
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1")],
      has_more: true,
      next_cursor: "cursor-1",
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.hasMoreMessages).toBe(true))
    mocks.chatApi.getMessages.mockClear()

    await act(async () => {
      await result.current.handleLoadOlderMessages()
    })

    expect(mocks.chatApi.getMessages).not.toHaveBeenCalled()
  })
})

describe("useMessengerController — group presence and read-receipt edges", () => {
  it("keeps detail presence for a group chat when a newer list entry has no presence", async () => {
    const detailPresence: Record<string, PresenceStatus> = {
      "peer-a": {
        active: true,
        last_seen_at: "2026-08-25T09:59:00Z",
      },
    }
    const listedGroup = makeGroupChat("group-1", ["user-1", "peer-a"], {
      updated_at: "2026-08-25T12:00:00Z",
    })
    const detailGroup = makeGroupChat("group-1", ["user-1", "peer-a"], {
      updated_at: "2026-08-25T10:00:00Z",
      presence: detailPresence,
      read_receipts: [{ user_id: "peer-a", last_read_at: "2026-08-25T09:59:00Z" }],
    })
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listedGroup],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(detailGroup)

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.activeChat?.read_receipts).toHaveLength(1))
    expect(result.current.activeChat?.updated_at).toBe("2026-08-25T12:00:00Z")
    expect(result.current.activeChat?.presence).toEqual(detailPresence)
  })

  it("does not count a group read receipt when last_read_at is invalid on a pre-1970 message", async () => {
    const group = makeGroupChat("group-1", ["user-1", "peer-a"], {
      read_receipts: [{ user_id: "peer-a", last_read_at: "not-a-date" }],
    })
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [group],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(group)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeMessage("m-1", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "1969-12-31T23:59:59.000Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.activeChat?.read_receipts).toHaveLength(1)
      expect(result.current.messages).toHaveLength(1)
    })
    expect(result.current.messages[0]?.seenByCount).toBe(0)
    expect(result.current.messages[0]?.seenByTotal).toBe(1)
  })

  it("does not count a group read receipt when message created_at is invalid on a post-1970 receipt", async () => {
    const group = makeGroupChat("group-1", ["user-1", "peer-a"], {
      read_receipts: [{ user_id: "peer-a", last_read_at: "2026-08-25T10:00:00Z" }],
    })
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [group],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(group)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeMessage("m-1", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "not-a-date",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.activeChat?.read_receipts).toHaveLength(1)
      expect(result.current.messages).toHaveLength(1)
    })
    expect(result.current.messages[0]?.seenByCount).toBe(0)
    expect(result.current.messages[0]?.seenByTotal).toBe(1)
  })
})

describe("useMessengerController — clearing chat older-history state", () => {
  it("does not abort or clear older-history loading for the selected chat when clearing another chat", async () => {
    const olderPage = createDeferred<MessagesListResponse>()
    const clearDeferred = createDeferred<ChatMaintenanceResult>()
    const signalRef: { current: AbortSignal | undefined } = { current: undefined }

    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation(
      (chatId: string, cursor?: string, _limit?: number, signal?: AbortSignal) => {
        if (chatId === "chat-2" && cursor === "c2") {
          signalRef.current = signal
          return olderPage.promise
        }
        if (chatId === "chat-2") {
          return Promise.resolve({
            items: [makeMessage("m-2", { chat_id: "chat-2" })],
            has_more: true,
            next_cursor: "c2",
          })
        }
        return Promise.resolve({
          items: [makeMessage("m-1", { chat_id: "chat-1" })],
          has_more: false,
          next_cursor: null,
        })
      }
    )
    mocks.chatApi.clearChat.mockReturnValue(clearDeferred.promise)

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-1")
      expect(result.current.messages[0]?.id).toBe("m-1")
    })

    act(() => {
      result.current.handleClearChat()
    })
    const clearConfirm = result.current.confirmDialog?.onConfirm
    if (!clearConfirm) throw new Error("Expected clear chat confirmation handler")

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()

    await waitFor(() => {
      expect(result.current.messages[0]?.id).toBe("m-2")
      expect(result.current.hasMoreMessages).toBe(true)
    })

    act(() => {
      void result.current.handleLoadOlderMessages()
    })
    await waitFor(() => {
      expect(result.current.isLoadingOlderMessages).toBe(true)
      expect(signalRef.current).toBeDefined()
    })
    expect(signalRef.current?.aborted).toBe(false)

    act(() => {
      clearConfirm()
    })
    await waitFor(() => expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1"))

    expect(signalRef.current?.aborted).toBe(false)
    expect(result.current.isLoadingOlderMessages).toBe(true)

    await act(async () => {
      olderPage.resolve({ items: [], has_more: false, next_cursor: null })
      clearDeferred.resolve(clearedResult("chat-1"))
      await Promise.all([olderPage.promise, clearDeferred.promise])
    })
  })

  it("clears isLoadingOlderMessages when clearing the selected chat", async () => {
    const olderPage = createDeferred<MessagesListResponse>()
    const clearDeferred = createDeferred<ChatMaintenanceResult>()

    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((_chatId: string, cursor?: string) => {
      if (cursor === "c1") return olderPage.promise
      return Promise.resolve({
        items: [makeMessage("m-1")],
        has_more: true,
        next_cursor: "c1",
      })
    })
    mocks.chatApi.clearChat.mockReturnValue(clearDeferred.promise)

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.hasMoreMessages).toBe(true))

    act(() => {
      void result.current.handleLoadOlderMessages()
    })
    await waitFor(() => expect(result.current.isLoadingOlderMessages).toBe(true))

    act(() => {
      result.current.handleClearChat()
    })
    const clearConfirm = result.current.confirmDialog?.onConfirm
    if (!clearConfirm) throw new Error("Expected clear chat confirmation handler")

    act(() => {
      clearConfirm()
    })
    await waitFor(() => expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1"))
    expect(result.current.isLoadingOlderMessages).toBe(false)

    await act(async () => {
      olderPage.resolve({ items: [], has_more: false, next_cursor: null })
      clearDeferred.resolve(clearedResult("chat-1"))
      await Promise.all([olderPage.promise, clearDeferred.promise])
    })
  })

  it("clears olderMessagesError when clearing the selected chat", async () => {
    const clearDeferred = createDeferred<ChatMaintenanceResult>()
    let failedOlderRequest = false

    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((_chatId: string, cursor?: string) => {
      if (cursor === "c1" && !failedOlderRequest) {
        failedOlderRequest = true
        return Promise.reject(new Error("network failure"))
      }
      return Promise.resolve({
        items: [makeMessage("m-1")],
        has_more: true,
        next_cursor: "c1",
      })
    })
    mocks.chatApi.clearChat.mockReturnValue(clearDeferred.promise)

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.hasMoreMessages).toBe(true))

    await act(async () => {
      await result.current.handleLoadOlderMessages()
    })
    await waitFor(() => expect(result.current.olderMessagesError).toBe(true))

    act(() => {
      result.current.handleClearChat()
    })
    const clearConfirm = result.current.confirmDialog?.onConfirm
    if (!clearConfirm) throw new Error("Expected clear chat confirmation handler")

    act(() => {
      clearConfirm()
    })
    await waitFor(() => expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1"))
    expect(result.current.olderMessagesError).toBe(false)

    await act(async () => {
      clearDeferred.resolve(clearedResult("chat-1"))
      await clearDeferred.promise
    })
  })
})
