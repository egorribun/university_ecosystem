// Behavioral tests for useMessengerController history, formatting, unread divider, and cache updates.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, MessagesListResponse } from "@/api/chat"
import { chatsQueryKey } from "@/api/hooks/messenger"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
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
  createObjectURL: vi.fn<(obj: Blob | MediaSource) => string>(),
  revokeObjectURL: vi.fn<(url: string) => void>(),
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

const createHttpError = (status: number): AxiosError => {
  const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() }
  return new AxiosError("request failed", "ERR_BAD_REQUEST", config, undefined, {
    data: {},
    status,
    statusText: String(status),
    headers: {},
    config,
  })
}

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
  mocks.createObjectURL.mockReset().mockReturnValue("blob:attachment-1")
  mocks.revokeObjectURL.mockReset()
  Object.defineProperty(URL, "createObjectURL", {
    value: mocks.createObjectURL,
    writable: true,
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    value: mocks.revokeObjectURL,
    writable: true,
  })
  mocks.chatApi.getChats.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockResolvedValue(makeChat("chat-1"))
  mocks.chatApi.getCurrentChat.mockResolvedValue(makeChat("chat-1"))
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  while (activeClients.length > 0) {
    activeClients.pop()?.clear()
  }
  await Promise.resolve()
})

describe("useMessengerController — single-chat detail, access denial, and message refresh", () => {
  it.each([403, 404])(
    "clears restored message history and resets hasMoreMessages on %i without invoking single-chat detail",
    async (status) => {
      const listedDm = makeChat("chat-1", { chat_type: "dm" })
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [listedDm],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockRejectedValue(createHttpError(status))

      const queryClient = createQueryClient()
      const staleAt = Date.now() - 60 * 60_000
      queryClient.setQueryData(chatsQueryKey, {
        items: [listedDm],
        has_more: false,
        next_cursor: null,
      })
      queryClient.setQueryData<MessagesListResponse>(
        ["messages", "chat-1"],
        {
          items: [makeMessage("m-secret", { sender_id: "peer-chat-1" })],
          has_more: true,
          next_cursor: "cursor-1",
        },
        { updatedAt: staleAt }
      )

      const { HookWrapper } = createHarness(queryClient)
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

      await waitFor(() => expect(result.current.messages).toEqual([]))
      expect(result.current.hasMoreMessages).toBe(false)
      expect(result.current.messagesError).toBe(false)
      expect(mocks.chatApi.getChat).not.toHaveBeenCalled()
      expect(queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])).toEqual({
        items: [],
        has_more: false,
        next_cursor: null,
      })
    }
  )

  it("applies authoritative server edits only on non-aborted message refetches", async () => {
    const listedDm = makeChat("chat-1", { chat_type: "dm" })
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-edit", {
          content: "original",
          edited_at: "2026-01-01T10:05:00Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.editMessage.mockResolvedValueOnce(
      makeMessage("m-edit", {
        content: "client edit",
        edited_at: "2026-01-01T10:05:00Z",
      })
    )

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())

    act(() => {
      result.current.handleEditMessage("m-edit", "original")
    })
    act(() => {
      result.current.setEditingMessageContent("client edit")
    })
    await act(async () => {
      result.current.handleSaveEdit("m-edit")
    })
    await waitFor(() =>
      expect(
        queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])?.items[0]?.content
      ).toBe("client edit")
    )

    let resolveCancelled!: (value: MessagesListResponse) => void
    mocks.chatApi.getMessages.mockImplementationOnce(
      () =>
        new Promise<MessagesListResponse>((resolve) => {
          resolveCancelled = resolve
        })
    )

    let cancelledRefetch!: ReturnType<typeof result.current.refetchMessages>
    act(() => {
      cancelledRefetch = result.current.refetchMessages()
    })
    await waitFor(() => expect(resolveCancelled).toBeTypeOf("function"))

    await act(async () => {
      await queryClient.cancelQueries({ queryKey: ["messages", "chat-1"] })
      resolveCancelled({
        items: [
          makeMessage("m-edit", {
            content: "cancelled copy",
            edited_at: "2026-01-01T10:05:00Z",
          }),
        ],
        has_more: false,
        next_cursor: null,
      })
      await cancelledRefetch
    })

    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-edit", {
          content: "server normalized edit",
          edited_at: "2026-01-01T10:05:00Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    await act(async () => {
      await result.current.refetchMessages()
    })

    expect(result.current.messages[0]?.text).toBe("server normalized edit")
  })

  it("prefers newer microsecond read_at and edited_at timestamps within the same millisecond when merging refetched messages", async () => {
    const listedDm = makeChat("chat-1", { chat_type: "dm" })
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-micro", {
          sender_id: "user-1",
          content: "initial edit",
          created_at: "2026-12-01T12:00:00.123000Z",
          edited_at: "2026-12-01T12:00:00.123400Z",
          read_status: true,
          read_at: "2026-12-01T12:00:00.123400Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages[0]?.text).toBe("initial edit")
      expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus).toBe("idle")
    })

    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-micro", {
          sender_id: "user-1",
          content: "newer edit",
          created_at: "2026-12-01T12:00:00.123000Z",
          edited_at: "2026-12-01T12:00:00.123600Z",
          read_status: true,
          read_at: "2026-12-01T12:00:00.123600Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    await act(async () => {
      await result.current.refetchMessages()
    })

    await waitFor(() => {
      expect(result.current.messages[0]).toMatchObject({
        text: "newer edit",
        editedAt: "2026-12-01T12:00:00.123600Z",
        readAt: "2026-12-01T12:00:00.123600Z",
      })
    })

    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [
        makeMessage("m-micro", {
          sender_id: "user-1",
          content: "stale edit",
          created_at: "2026-12-01T12:00:00.123000Z",
          edited_at: "2026-12-01T12:00:00.123200Z",
          read_status: true,
          read_at: "2026-12-01T12:00:00.123200Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    await act(async () => {
      await result.current.refetchMessages()
    })

    expect(result.current.messages[0]).toMatchObject({
      text: "newer edit",
      editedAt: "2026-12-01T12:00:00.123600Z",
      readAt: "2026-12-01T12:00:00.123600Z",
    })
  })
})

describe("useMessengerController — older history pagination abort guards", () => {
  it("ignores late older-message responses and rejections after switching away from a chat", async () => {
    const chat1 = makeChat("chat-1")
    const chat2 = makeChat("chat-2")
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [chat1, chat2],
      has_more: false,
      next_cursor: null,
    })

    let resolveChat1Older!: (value: MessagesListResponse) => void
    let rejectChat2Older!: (reason: Error) => void

    mocks.chatApi.getMessages.mockImplementation((chatId: string, cursor?: string) => {
      if (chatId === "chat-1" && cursor === "cursor-chat-1") {
        return new Promise<MessagesListResponse>((resolve) => {
          resolveChat1Older = resolve
        })
      }
      if (chatId === "chat-2" && cursor === "cursor-chat-2") {
        return new Promise<MessagesListResponse>((_resolve, reject) => {
          rejectChat2Older = reject
        })
      }
      if (chatId === "chat-1") {
        return Promise.resolve({
          items: [makeMessage("c1-m2", { chat_id: "chat-1" })],
          has_more: true,
          next_cursor: "cursor-chat-1",
        })
      }
      return Promise.resolve({
        items: [makeMessage("c2-m2", { chat_id: "chat-2" })],
        has_more: true,
        next_cursor: "cursor-chat-2",
      })
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.messages[0]?.id).toBe("c1-m2"))

    let chat1OlderRequest!: Promise<void>
    act(() => {
      chat1OlderRequest = result.current.handleLoadOlderMessages()
    })
    await waitFor(() => expect(resolveChat1Older).toBeTypeOf("function"))

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    await waitFor(() => expect(result.current.messages[0]?.id).toBe("c2-m2"))

    await act(async () => {
      resolveChat1Older({
        items: [
          makeMessage("c1-m1-late", { chat_id: "chat-1", created_at: "2026-01-01T09:00:00Z" }),
        ],
        has_more: false,
        next_cursor: null,
      })
      await chat1OlderRequest
    })

    const chat1Cache = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])
    expect(chat1Cache?.items.map((message) => message.id)).toEqual(["c1-m2"])
    expect(chat1Cache?.has_more).toBe(true)

    let chat2OlderRequest!: Promise<void>
    act(() => {
      chat2OlderRequest = result.current.handleLoadOlderMessages()
    })
    await waitFor(() => expect(rejectChat2Older).toBeTypeOf("function"))

    mocks.paramsRef.current = { chatId: "chat-1" }
    rerender()
    await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

    await act(async () => {
      rejectChat2Older(new Error("aborted after navigation"))
      await chat2OlderRequest
    })

    expect(result.current.olderMessagesError).toBe(false)
  })

  it("keeps deduplicating the current chat's older-history request when an aborted request from another chat settles", async () => {
    const chat1 = makeChat("chat-1")
    const chat2 = makeChat("chat-2")
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [chat1, chat2],
      has_more: false,
      next_cursor: null,
    })

    let resolveChat1Older!: (value: MessagesListResponse) => void
    let resolveChat2Older!: (value: MessagesListResponse) => void
    let chat2OlderCalls = 0

    mocks.chatApi.getMessages.mockImplementation((chatId: string, cursor?: string) => {
      if (chatId === "chat-1" && cursor === "cursor-1") {
        return new Promise<MessagesListResponse>((resolve) => {
          resolveChat1Older = resolve
        })
      }
      if (chatId === "chat-2" && cursor === "cursor-2") {
        chat2OlderCalls += 1
        return new Promise<MessagesListResponse>((resolve) => {
          resolveChat2Older = resolve
        })
      }
      return Promise.resolve({
        items: [makeMessage(`${chatId}-latest`, { chat_id: chatId })],
        has_more: true,
        next_cursor: chatId === "chat-1" ? "cursor-1" : "cursor-2",
      })
    })

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.messages[0]?.id).toBe("chat-1-latest"))

    let staleRequest!: Promise<void>
    act(() => {
      staleRequest = result.current.handleLoadOlderMessages()
    })
    await waitFor(() => expect(resolveChat1Older).toBeTypeOf("function"))

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    await waitFor(() => expect(result.current.messages[0]?.id).toBe("chat-2-latest"))

    let activeRequest!: Promise<void>
    act(() => {
      activeRequest = result.current.handleLoadOlderMessages()
    })
    await waitFor(() => expect(resolveChat2Older).toBeTypeOf("function"))
    expect(chat2OlderCalls).toBe(1)

    await act(async () => {
      resolveChat1Older({
        items: [],
        has_more: false,
        next_cursor: null,
      })
      await staleRequest
    })

    let dedupedRequest!: Promise<void>
    act(() => {
      dedupedRequest = result.current.handleLoadOlderMessages()
    })
    expect(chat2OlderCalls).toBe(1)

    await act(async () => {
      resolveChat2Older({
        items: [
          makeMessage("chat-2-older", {
            chat_id: "chat-2",
            created_at: "2026-01-01T09:00:00Z",
          }),
        ],
        has_more: false,
        next_cursor: null,
      })
      await Promise.all([activeRequest, dedupedRequest])
    })

    expect(result.current.messages.map((message) => message.id)).toEqual([
      "chat-2-older",
      "chat-2-latest",
    ])
  })

  it.each(["resolve", "reject"] as const)(
    "ignores a stale older-message %s after an account switch on the same chat route",
    async (outcome) => {
      const chat1 = makeChat("chat-1")
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [chat1],
        has_more: false,
        next_cursor: null,
      })

      let resolveUserAOlder!: (value: MessagesListResponse) => void
      let rejectUserAOlder!: (reason: Error) => void

      mocks.chatApi.getMessages.mockImplementation((chatId: string, cursor?: string) => {
        if (chatId === "chat-1" && cursor === "cursor-user-a") {
          return new Promise<MessagesListResponse>((resolve, reject) => {
            resolveUserAOlder = resolve
            rejectUserAOlder = reject
          })
        }
        return Promise.resolve({
          items: [makeMessage("user-a-latest", { chat_id: "chat-1", sender_id: "user-1" })],
          has_more: true,
          next_cursor: "cursor-user-a",
        })
      })

      const { queryClient, HookWrapper } = createHarness()
      const { result, rerender } = renderHook(() => useMessengerController(), {
        wrapper: HookWrapper,
      })

      await waitFor(() => expect(result.current.messages[0]?.id).toBe("user-a-latest"))

      let olderRequest!: Promise<void>
      act(() => {
        olderRequest = result.current.handleLoadOlderMessages()
      })
      await waitFor(() => expect(resolveUserAOlder).toBeTypeOf("function"))

      mocks.authUserRef.current = {
        id: "user-2",
        email: "user2@example.com",
        full_name: "User Two",
        avatar_url: null,
        is_active: true,
        role: "student",
      }
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [],
        has_more: false,
        next_cursor: null,
      })
      act(() => {
        invalidateSessionEpoch()
        queryClient.clear()
        rerender()
      })
      await waitFor(() => expect(result.current.currentUserId).toBe("user-2"))
      await waitFor(() =>
        expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus ?? "idle").toBe(
          "idle"
        )
      )

      await act(async () => {
        if (outcome === "resolve") {
          resolveUserAOlder({
            items: [
              makeMessage("user-a-private", {
                chat_id: "chat-1",
                sender_id: "user-1",
                content: "User A private message",
                created_at: "2026-01-01T08:00:00Z",
              }),
            ],
            has_more: true,
            next_cursor: "cursor-user-a-older",
          })
        } else {
          rejectUserAOlder(new Error("stale session failure"))
        }
        await olderRequest
      })

      const cached = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])
      expect(cached?.items.map((message) => message.id) ?? []).not.toContain("user-a-private")
      expect(result.current.olderMessagesError).toBe(false)
    }
  )

  it("ignores a late older-message response after clearing the chat", async () => {
    const chat1 = makeChat("chat-1")
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [chat1],
      has_more: false,
      next_cursor: null,
    })

    let resolveOlder!: (value: MessagesListResponse) => void
    let resolveClearChat!: (value: { status: string }) => void
    let cleared = false

    mocks.chatApi.getMessages.mockImplementation((chatId: string, cursor?: string) => {
      if (chatId === "chat-1" && cursor === "cursor-clear") {
        return new Promise<MessagesListResponse>((resolve) => {
          resolveOlder = resolve
        })
      }
      if (cleared) {
        return Promise.resolve({
          items: [],
          has_more: false,
          next_cursor: null,
        })
      }
      return Promise.resolve({
        items: [makeMessage("c1-latest", { chat_id: "chat-1" })],
        has_more: true,
        next_cursor: "cursor-clear",
      })
    })
    mocks.chatApi.clearChat.mockReturnValueOnce(
      new Promise<{ status: string }>((resolve) => {
        resolveClearChat = resolve
      })
    )

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.messages[0]?.id).toBe("c1-latest"))

    let olderRequest!: Promise<void>
    act(() => {
      olderRequest = result.current.handleLoadOlderMessages()
    })
    await waitFor(() => expect(resolveOlder).toBeTypeOf("function"))

    cleared = true
    act(() => {
      result.current.handleClearChat()
    })
    act(() => {
      result.current.confirmDialog?.onConfirm()
    })
    await waitFor(() => expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1"))
    await act(async () => {
      resolveClearChat({ status: "ok" })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.messages).toEqual([]))
    expect(result.current.hasMoreMessages).toBe(false)

    await act(async () => {
      resolveOlder({
        items: [
          makeMessage("c1-older-after-clear", {
            chat_id: "chat-1",
            created_at: "2026-01-01T08:00:00Z",
          }),
        ],
        has_more: true,
        next_cursor: "cursor-after-clear",
      })
      await olderRequest
    })

    expect(result.current.messages).toEqual([])
    expect(result.current.hasMoreMessages).toBe(false)
  })

  it.each(["resolve", "reject"] as const)(
    "clears loading state and ignores a stale older-message %s when session epoch advances on the same account and chat",
    async (outcome) => {
      const chat1 = makeChat("chat-1")
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [chat1],
        has_more: false,
        next_cursor: null,
      })

      let resolveOlder!: (value: MessagesListResponse) => void
      let rejectOlder!: (reason: Error) => void

      mocks.chatApi.getMessages.mockImplementation((chatId: string, cursor?: string) => {
        if (chatId === "chat-1" && cursor === "cursor-epoch") {
          return new Promise<MessagesListResponse>((resolve, reject) => {
            resolveOlder = resolve
            rejectOlder = reject
          })
        }
        return Promise.resolve({
          items: [makeMessage("c1-latest", { chat_id: "chat-1" })],
          has_more: true,
          next_cursor: "cursor-epoch",
        })
      })

      const { queryClient, HookWrapper } = createHarness()
      const { result } = renderHook(() => useMessengerController(), {
        wrapper: HookWrapper,
      })

      await waitFor(() => expect(result.current.messages[0]?.id).toBe("c1-latest"))

      let olderRequest!: Promise<void>
      act(() => {
        olderRequest = result.current.handleLoadOlderMessages()
      })
      await waitFor(() => expect(resolveOlder).toBeTypeOf("function"))
      expect(result.current.isLoadingOlderMessages).toBe(true)

      act(() => {
        invalidateSessionEpoch()
      })

      await act(async () => {
        if (outcome === "resolve") {
          resolveOlder({
            items: [
              makeMessage("c1-stale-epoch", {
                chat_id: "chat-1",
                created_at: "2026-01-01T08:00:00Z",
              }),
            ],
            has_more: true,
            next_cursor: "cursor-stale-next",
          })
        } else {
          rejectOlder(new Error("stale epoch failure"))
        }
        await olderRequest
      })

      expect(result.current.isLoadingOlderMessages).toBe(false)
      const cached = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])
      expect(cached?.items.map((message) => message.id) ?? []).not.toContain("c1-stale-epoch")
      expect(result.current.olderMessagesError).toBe(false)
    }
  )
})

describe("useMessengerController — active chat matching and message formatting", () => {
  it("returns null activeChat for an empty chatId param and rejects mismatched single-chat detail ids", async () => {
    const emptyIdChat = makeChat("")
    mocks.paramsRef.current = { chatId: "" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [emptyIdChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(makeChat("chat-other"))

    const { queryClient, HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.contacts).toHaveLength(1))
    expect(result.current.activeChat).toBeNull()

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()

    await waitFor(() =>
      expect(queryClient.getQueryData<Chat>(["chats", "chat-2"])?.id).toBe("chat-other")
    )
    await waitFor(() =>
      expect(queryClient.getQueryState(["chats", "chat-2"])?.fetchStatus).toBe("idle")
    )
    expect(result.current.activeChat).toBeNull()
  })

  it("marks only the current user's latest read message with isLastRead even after a peer's read message", () => {
    const listedDm = makeChat("chat-1")
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })

    const seededMessages: MessagesListResponse = {
      items: [
        makeMessage("m-own-read", {
          sender_id: "user-1",
          created_at: "2026-01-01T10:00:00Z",
          read_status: true,
          read_at: "2026-01-01T10:01:00Z",
        }),
        makeMessage("m-peer-read", {
          sender_id: "peer-chat-1",
          created_at: "2026-01-01T10:02:00Z",
          read_status: true,
          read_at: "2026-01-01T10:03:00Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    }
    mocks.chatApi.getMessages.mockResolvedValue(seededMessages)

    const queryClient = createQueryClient()
    queryClient.setQueryData(chatsQueryKey, {
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData(["messages", "chat-1"], seededMessages)

    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    expect(result.current.messages.map((message) => [message.id, message.isLastRead])).toEqual([
      ["m-own-read", true],
      ["m-peer-read", false],
    ])
  })

  it("keeps the seen marker on the latest of several read messages while a newer one is still unread", () => {
    const listedDm = makeChat("chat-1")
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })

    const seededMessages: MessagesListResponse = {
      items: [
        makeMessage("m-read-first", {
          sender_id: "user-1",
          created_at: "2026-01-01T10:00:00Z",
          read_status: true,
          read_at: "2026-01-01T10:01:00Z",
        }),
        makeMessage("m-read-second", {
          sender_id: "user-1",
          created_at: "2026-01-01T10:02:00Z",
          read_status: true,
          read_at: "2026-01-01T10:03:00Z",
        }),
        makeMessage("m-unread-newest", {
          sender_id: "user-1",
          created_at: "2026-01-01T10:04:00Z",
          read_status: false,
          read_at: null,
        }),
      ],
      has_more: false,
      next_cursor: null,
    }
    mocks.chatApi.getMessages.mockResolvedValue(seededMessages)

    const queryClient = createQueryClient()
    queryClient.setQueryData(chatsQueryKey, {
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData(["messages", "chat-1"], seededMessages)

    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    expect(result.current.messages.map((message) => [message.id, message.isLastRead])).toEqual([
      ["m-read-first", false],
      ["m-read-second", true],
      ["m-unread-newest", false],
    ])
  })

  it("starts a new group across calendar days within five minutes and keeps exact five-minute gaps grouped", async () => {
    const listedDm = makeChat("chat-1")
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeMessage("m-1", { created_at: "2026-01-01T10:00:00.000Z" }),
        makeMessage("m-2", { created_at: "2026-01-01T10:05:00.000Z" }),
        makeMessage("m-3", { created_at: "2026-01-01T10:10:00.001Z" }),
        makeMessage("m-4", { created_at: "2026-01-01T23:58:00.000Z" }),
        makeMessage("m-5", { created_at: "2026-01-02T00:01:00.000Z" }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(5))

    expect(
      result.current.messages.map((message) => ({
        id: message.id,
        showDateDivider: message.showDateDivider,
        isGroupStart: message.isGroupStart,
      }))
    ).toEqual([
      { id: "m-1", showDateDivider: true, isGroupStart: true },
      { id: "m-2", showDateDivider: false, isGroupStart: false },
      { id: "m-3", showDateDivider: false, isGroupStart: true },
      { id: "m-4", showDateDivider: false, isGroupStart: true },
      { id: "m-5", showDateDivider: true, isGroupStart: true },
    ])
  })

  it("computes group seenByCount and seenByTotal strictly per participant receipt timestamp", async () => {
    const group = makeGroupChat("group-1", ["user-1", "peer-a", "peer-b", "peer-c"])
    const groupDetail = makeGroupChat("group-1", ["user-1", "peer-a", "peer-b", "peer-c"], {
      read_receipts: [
        { user_id: "peer-a", last_read_at: "2026-01-01T10:05:00Z" },
        { user_id: "peer-b", last_read_at: "2026-01-01T09:50:00Z" },
      ],
    })
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [group],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(groupDetail)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeMessage("m-seen-by-a", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:00:00Z",
        }),
        makeMessage("m-exact-boundary", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:05:00Z",
        }),
        makeMessage("m-unseen", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:06:00Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.activeChat?.read_receipts).toHaveLength(2))
    await waitFor(() => expect(result.current.messages).toHaveLength(3))

    expect(
      result.current.messages.map((message) => ({
        id: message.id,
        seenByCount: message.seenByCount,
        seenByTotal: message.seenByTotal,
      }))
    ).toEqual([
      { id: "m-seen-by-a", seenByCount: 1, seenByTotal: 3 },
      { id: "m-exact-boundary", seenByCount: 1, seenByTotal: 3 },
      { id: "m-unseen", seenByCount: 0, seenByTotal: 3 },
    ])
  })

  it("falls back to Me and an empty avatar for own messages when profile fields are null", async () => {
    mocks.authUserRef.current = {
      id: "user-1",
      email: "user1@example.com",
      full_name: null,
      avatar_url: null,
      is_active: true,
      role: "student",
    }
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-own", { sender_id: "user-1" })],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    expect(result.current.messages[0]?.senderName).toBe("You")
    expect(result.current.messages[0]?.senderAvatar).toBe("")
  })
})

describe("useMessengerController — unread divider scoping and history settlement", () => {
  it("keeps the unread divider unresolved when accountId is empty", async () => {
    mocks.authUserRef.current = {
      id: "",
      email: "anon@example.com",
      full_name: "Anon",
      avatar_url: null,
      is_active: true,
      role: "student",
    }
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1", { unread_count: 1 })],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-unread", { sender_id: "peer-chat-1" })],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))
    await waitFor(() =>
      expect(queryClient.getQueryState(["messages", "chat-1"])?.fetchStatus).toBe("idle")
    )
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())

    expect(result.current.unreadDividerPending).toBe(true)
    expect(result.current.firstUnreadMessageId).toBeNull()
  })

  it("resets the unread divider when switching chats or accounts directly", async () => {
    const chat1 = makeChat("chat-1", { unread_count: 1 })
    const chat2 = makeChat("chat-2", { unread_count: 1 })
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [chat1, chat2],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((chatId: string) => {
      if (chatId === "chat-1") {
        return Promise.resolve({
          items: [makeMessage("c1-peer", { chat_id: "chat-1", sender_id: "peer-chat-1" })],
          has_more: false,
          next_cursor: null,
        })
      }
      return Promise.resolve({
        items: [
          makeMessage("c2-peer", {
            chat_id: "chat-2",
            sender_id: "peer-chat-2",
            created_at: "2026-01-01T10:00:00Z",
          }),
          makeMessage("c2-user1", {
            chat_id: "chat-2",
            sender_id: "user-1",
            created_at: "2026-01-01T10:01:00Z",
          }),
        ],
        has_more: false,
        next_cursor: null,
      })
    })

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.unreadDividerPending).toBe(false))
    expect(result.current.firstUnreadMessageId).toBe("c1-peer")

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()

    await waitFor(() => expect(result.current.firstUnreadMessageId).toBe("c2-peer"))
    expect(result.current.unreadDividerPending).toBe(false)

    mocks.authUserRef.current = {
      id: "user-2",
      email: "user2@example.com",
      full_name: "User Two",
      avatar_url: null,
      is_active: true,
      role: "student",
    }
    rerender()

    await waitFor(() => expect(result.current.firstUnreadMessageId).toBe("c2-user1"))
    expect(result.current.unreadDividerPending).toBe(false)
  })

  it("waits for a background message refetch to settle before resolving the unread divider", async () => {
    const listedDm = makeChat("chat-1", { unread_count: 1 })
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })

    let resolveFreshMessages!: (value: MessagesListResponse) => void
    mocks.chatApi.getMessages.mockImplementationOnce(
      () =>
        new Promise<MessagesListResponse>((resolve) => {
          resolveFreshMessages = resolve
        })
    )

    const queryClient = createQueryClient()
    queryClient.setQueryData<MessagesListResponse>(
      ["messages", "chat-1"],
      {
        items: [
          makeMessage("m-old", {
            sender_id: "peer-chat-1",
            created_at: "2026-01-01T09:00:00Z",
          }),
        ],
        has_more: false,
        next_cursor: null,
      },
      { updatedAt: Date.now() - 60 * 60_000 }
    )

    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(resolveFreshMessages).toBeTypeOf("function"))
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    expect(result.current.messagesLoading).toBe(false)
    expect(result.current.unreadDividerPending).toBe(true)
    expect(result.current.firstUnreadMessageId).toBeNull()

    await act(async () => {
      resolveFreshMessages({
        items: [
          makeMessage("m-old", {
            sender_id: "peer-chat-1",
            created_at: "2026-01-01T09:00:00Z",
          }),
          makeMessage("m-fresh-unread", {
            sender_id: "peer-chat-1",
            created_at: "2026-01-01T10:05:00Z",
          }),
        ],
        has_more: false,
        next_cursor: null,
      })
    })

    await waitFor(() => expect(result.current.unreadDividerPending).toBe(false))
    expect(result.current.firstUnreadMessageId).toBe("m-fresh-unread")
  })
})

describe("useMessengerController — send ordering and mutation cache invalidations", () => {
  it("appends sent messages when any cached message has an invalid timestamp and inserts at index 0 when earlier than all valid timestamps", async () => {
    const chat1 = makeChat("chat-1")
    const chat2 = makeChat("chat-2")
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [chat1, chat2],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((chatId: string) => {
      if (chatId === "chat-1") {
        return Promise.resolve({
          items: [
            makeMessage("m-1-valid", { chat_id: "chat-1", created_at: "2026-01-01T10:10:00Z" }),
            makeMessage("m-2-invalid", { chat_id: "chat-1", created_at: "not-a-timestamp" }),
          ],
          has_more: false,
          next_cursor: null,
        })
      }
      return Promise.resolve({
        items: [makeMessage("m-later", { chat_id: "chat-2", created_at: "2026-01-01T10:10:00Z" })],
        has_more: false,
        next_cursor: null,
      })
    })

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.messages).toHaveLength(2))
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())
    await waitFor(() => expect(mocks.chatApi.getChats.mock.calls.length).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    mocks.chatApi.sendMessage.mockResolvedValueOnce(
      makeMessage("m-appended", {
        chat_id: "chat-1",
        content: "arrived late",
        created_at: "2026-01-01T10:05:00Z",
      })
    )

    await act(async () => {
      await result.current.handleSendMessage("arrived late", [])
    })

    expect(result.current.messages.map((message) => message.id)).toEqual([
      "m-1-valid",
      "m-2-invalid",
      "m-appended",
    ])

    const callsBeforeChat2 = mocks.chatApi.getChats.mock.calls.length
    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()

    await waitFor(() =>
      expect(result.current.messages.map((message) => message.id)).toEqual(["m-later"])
    )
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(mocks.chatApi.getChats.mock.calls.length).toBeGreaterThan(callsBeforeChat2)
    )
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    const sentEarlier = makeMessage("m-earlier", {
      chat_id: "chat-2",
      content: "earlier message",
      created_at: "2026-01-01T10:05:00Z",
    })
    mocks.chatApi.sendMessage.mockResolvedValueOnce(sentEarlier)
    mocks.chatApi.getChats.mockResolvedValue({
      items: [chat1, makeChat("chat-2", { last_message: sentEarlier })],
      has_more: false,
      next_cursor: null,
    })

    await act(async () => {
      await result.current.handleSendMessage("earlier message", [])
    })

    expect(result.current.messages.map((message) => message.id)).toEqual(["m-earlier", "m-later"])
    await waitFor(() =>
      expect(result.current.contacts.find((contact) => contact.id === "chat-2")?.lastMessage).toBe(
        "earlier message"
      )
    )
  })

  it("sets hasMoreMessages to false when a sent message seeds an uncached chat history", async () => {
    const listedDm = makeChat("chat-1")
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [listedDm],
      has_more: false,
      next_cursor: null,
    })

    let resolveInitialMessages!: (value: MessagesListResponse) => void
    mocks.chatApi.getMessages.mockImplementationOnce(
      () =>
        new Promise<MessagesListResponse>((resolve) => {
          resolveInitialMessages = resolve
        })
    )

    const sentMessage = makeMessage("m-first", { content: "hello" })
    mocks.chatApi.sendMessage.mockResolvedValueOnce(sentMessage)

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(resolveInitialMessages).toBeTypeOf("function"))
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    await act(async () => {
      await result.current.handleSendMessage("hello", [])
    })

    expect(result.current.hasMoreMessages).toBe(false)
    expect(queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])?.has_more).toBe(
      false
    )

    await act(async () => {
      resolveInitialMessages({
        items: [sentMessage],
        has_more: false,
        next_cursor: null,
      })
    })
  })

  it("invalidates only chat queries after creating a direct chat", async () => {
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    const createdDm = makeChat("chat-created")
    mocks.chatApi.createChat.mockResolvedValueOnce(createdDm)

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.chatsFetching).toBe(false))
    queryClient.setQueryData(["unrelated"], { intact: true })

    mocks.chatApi.getChats.mockResolvedValue({
      items: [createdDm],
      has_more: false,
      next_cursor: null,
    })

    act(() => {
      result.current.handleCreateChat("peer-chat-created")
    })

    await waitFor(() =>
      expect(result.current.contacts.map((contact) => contact.id)).toEqual(["chat-created"])
    )
    expect(queryClient.getQueryState(["unrelated"])?.isInvalidated).toBe(false)
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/messenger/$chatId",
      params: { chatId: "chat-created" },
      ignoreBlocker: true,
    })
  })

  it("invalidates only chat queries after creating a group chat", async () => {
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    const createdGroup = makeGroupChat("group-created", ["user-1", "peer-a", "peer-b"], {
      name: "Study Group",
    })
    mocks.chatApi.createGroup.mockResolvedValueOnce(createdGroup)

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.chatsFetching).toBe(false))
    queryClient.setQueryData(["unrelated"], { intact: true })

    mocks.chatApi.getChats.mockResolvedValue({
      items: [createdGroup],
      has_more: false,
      next_cursor: null,
    })

    act(() => {
      result.current.handleCreateGroup("Study Group", ["peer-a", "peer-b"])
    })

    await waitFor(() =>
      expect(result.current.contacts.map((contact) => contact.id)).toEqual(["group-created"])
    )
    expect(queryClient.getQueryState(["unrelated"])?.isInvalidated).toBe(false)
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/messenger/$chatId",
      params: { chatId: "group-created" },
      ignoreBlocker: true,
    })
  })

  it("invalidates chat queries on group rename without touching unrelated cache keys", async () => {
    const initialGroup = makeGroupChat("group-1", ["user-1", "peer-a"], { name: "Old Title" })
    const renamedGroup = makeGroupChat("group-1", ["user-1", "peer-a"], { name: "New Title" })
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [initialGroup],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(initialGroup)
    mocks.chatApi.renameChat.mockResolvedValueOnce(renamedGroup)

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.contacts[0]?.name).toBe("Old Title"))
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())
    await waitFor(() => expect(mocks.chatApi.getChats.mock.calls.length).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    queryClient.setQueryData(["unrelated"], { intact: true })
    queryClient.setQueryData(["", "group-1"], { intact: true })

    mocks.chatApi.getChats.mockResolvedValue({
      items: [renamedGroup],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(renamedGroup)

    act(() => {
      result.current.handleRenameGroup("New Title")
    })

    await waitFor(() => expect(result.current.contacts[0]?.name).toBe("New Title"))
    expect(queryClient.getQueryState(["unrelated"])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["", "group-1"])?.isInvalidated).toBe(false)
  })

  it("invalidates chat queries on member addition without touching unrelated cache keys", async () => {
    const initialGroup = makeGroupChat("group-1", ["user-1", "peer-a"])
    const expandedGroup = makeGroupChat("group-1", ["user-1", "peer-a", "peer-b"])
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [initialGroup],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(initialGroup)
    mocks.chatApi.addParticipant.mockResolvedValueOnce(expandedGroup)

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.contacts[0]?.memberCount).toBe(2))
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())
    await waitFor(() => expect(mocks.chatApi.getChats.mock.calls.length).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    queryClient.setQueryData(["unrelated"], { intact: true })
    queryClient.setQueryData(["", "group-1"], { intact: true })

    mocks.chatApi.getChats.mockResolvedValue({
      items: [expandedGroup],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(expandedGroup)

    act(() => {
      result.current.handleAddMember("peer-b")
    })

    await waitFor(() => expect(result.current.contacts[0]?.memberCount).toBe(3))
    expect(queryClient.getQueryState(["unrelated"])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["", "group-1"])?.isInvalidated).toBe(false)
  })

  it("invalidates chat queries on member removal and exits the group only when removing self", async () => {
    const threeMembers = makeGroupChat("group-1", ["user-1", "peer-a", "peer-b"])
    const twoMembers = makeGroupChat("group-1", ["user-1", "peer-a"])
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [threeMembers],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(threeMembers)
    mocks.chatApi.removeParticipant.mockResolvedValue({ status: "ok" })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.contacts[0]?.memberCount).toBe(3))
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())
    await waitFor(() => expect(mocks.chatApi.getChats.mock.calls.length).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    act(() => {
      result.current.setShowGroupInfo(true)
    })
    queryClient.setQueryData(["unrelated"], { intact: true })
    queryClient.setQueryData(["", "group-1"], { intact: true })

    mocks.chatApi.getChats.mockResolvedValue({
      items: [twoMembers],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(twoMembers)

    act(() => {
      result.current.handleRemoveMember("peer-b")
    })
    act(() => {
      result.current.confirmDialog?.onConfirm()
    })

    await waitFor(() => expect(result.current.contacts[0]?.memberCount).toBe(2))
    expect(queryClient.getQueryState(["unrelated"])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["", "group-1"])?.isInvalidated).toBe(false)
    expect(result.current.showGroupInfo).toBe(true)
    expect(mocks.navigate).not.toHaveBeenCalled()

    act(() => {
      result.current.handleRemoveMember("user-1")
    })
    act(() => {
      result.current.confirmDialog?.onConfirm()
    })

    await waitFor(() => expect(result.current.showGroupInfo).toBe(false))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", ignoreBlocker: true })
  })
})
