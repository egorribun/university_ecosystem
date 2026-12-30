// Behavioral tests for useMessengerController chat pagination, merging, and send scoping.
import { I18nextProvider } from "react-i18next"
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useLayoutEffect, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enMessenger from "@/i18n/locales/en/messenger.json"
import type { ChatsListResponse, Message, MessagesListResponse } from "@/api/chat"
import { chatsQueryKey } from "@/api/hooks/messenger"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import {
  createControllerHarness,
  makeControllerChat as makeChat,
  makeControllerMessage as makeMessage,
  markSessionStaleFromOtherTab,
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

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { gcTime: 0 },
    },
  })

const createHarness = (queryClient = createQueryClient()) => createControllerHarness(queryClient)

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
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  restoreCurrentBrowserSession()
  await Promise.resolve()
})

describe("useMessengerController — message formatting and hydration merging", () => {
  it("renders an empty timestamp when a message has an empty created_at string", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-empty-ts", { created_at: "" })],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    expect(result.current.messages[0]?.timestamp).toBe("")
  })

  it("adopts a valid server edit when the live cache has an unparseable edited_at timestamp", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-1", {
            content: "stale text",
            edited_at: "not-a-valid-date",
          }),
        ],
        has_more: true,
        next_cursor: "older-cursor",
      })
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-1", {
            content: "server edited text",
            edited_at: "2026-01-01T11:00:00Z",
          }),
        ],
        has_more: false,
        next_cursor: null,
      })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    await act(async () => {
      await result.current.handleLoadOlderMessages()
    })

    expect(result.current.messages[0]?.text).toBe("server edited text")
    expect(result.current.messages[0]?.editedAt).toBe("2026-01-01T11:00:00Z")
  })

  it("repairs reactions for each message against its own pre-request snapshot during refetch", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    const m1Reactions = [{ emoji: "👍", count: 1, reacted_by_me: true }]
    const m2Reactions = [{ emoji: "🔥", count: 1, reacted_by_me: false }]
    const m2RepairedReactions = [{ emoji: "🔥", count: 3, reacted_by_me: true }]

    mocks.chatApi.getMessages
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-1", { created_at: "2026-01-01T10:00:00Z", reactions: m1Reactions }),
          makeMessage("m-2", { created_at: "2026-01-01T10:01:00Z", reactions: m2Reactions }),
        ],
        has_more: false,
        next_cursor: null,
      })
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-1", { created_at: "2026-01-01T10:00:00Z", reactions: m1Reactions }),
          makeMessage("m-2", {
            created_at: "2026-01-01T10:01:00Z",
            reactions: m2RepairedReactions,
          }),
        ],
        has_more: false,
        next_cursor: null,
      })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(2))
    await act(async () => {
      await result.current.refetchMessages()
    })

    await waitFor(() => {
      const second = result.current.messages.find((item) => item.id === "m-2")
      expect(second?.reactions).toEqual([{ emoji: "🔥", count: 3, reactedByMe: true }])
    })
  })

  it("adopts server content and edited_at on authoritative edit refresh unless the message was deleted", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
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

    act(() => {
      result.current.handleEditMessage("m-edit", "original")
    })
    act(() => {
      result.current.setEditingMessageContent("client edit")
    })
    await act(async () => {
      result.current.handleSaveEdit("m-edit")
    })
    await waitFor(() => expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1))

    // Server refresh returns normalized server content at the same edited_at timestamp.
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

    // A second confirmed edit that gets tombstoned concurrently during refresh keeps its deleted state.
    mocks.chatApi.editMessage.mockResolvedValueOnce(
      makeMessage("m-edit", {
        content: "second edit",
        edited_at: "2026-01-01T10:05:00Z",
      })
    )
    act(() => {
      result.current.handleEditMessage("m-edit", "server normalized edit")
    })
    act(() => {
      result.current.setEditingMessageContent("second edit")
    })
    await act(async () => {
      result.current.handleSaveEdit("m-edit")
    })
    await waitFor(() => expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2))

    let resolveRefetch!: (value: MessagesListResponse) => void
    mocks.chatApi.getMessages.mockImplementationOnce(
      () =>
        new Promise<MessagesListResponse>((resolve) => {
          resolveRefetch = resolve
        })
    )
    let pendingRefetch!: ReturnType<typeof result.current.refetchMessages>
    act(() => {
      pendingRefetch = result.current.refetchMessages()
    })
    await waitFor(() => expect(resolveRefetch).toBeTypeOf("function"))

    act(() => {
      queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], (current) => ({
        items: (current?.items ?? []).map((item) =>
          item.id === "m-edit" ? { ...item, deleted_at: "2026-01-01T10:09:00Z" } : item
        ),
        has_more: false,
        next_cursor: null,
      }))
    })
    await act(async () => {
      resolveRefetch({
        items: [
          makeMessage("m-edit", {
            content: "stale server copy",
            edited_at: "2026-01-01T10:05:00Z",
          }),
        ],
        has_more: false,
        next_cursor: null,
      })
      await pendingRefetch
    })
    expect(result.current.messages[0]?.deletedAt).toBe("2026-01-01T10:09:00Z")
    expect(result.current.messages[0]?.text).toBe("")
  })

  it("hydrates cleanly when both cached and fetched message pages are empty", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [],
      has_more: false,
      next_cursor: null,
    })

    const queryClient = createQueryClient()
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
      items: [],
      has_more: true,
      next_cursor: "stale-cursor",
    })
    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await act(async () => {
      await result.current.refetchMessages()
    })
    expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.hasMoreMessages).toBe(false))
    expect(result.current.messagesError).toBe(false)
    expect(result.current.messages).toEqual([])
  })

  it("redacts a cached reply quote when a message refetch reports the quoted target deleted", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-reply", {
            reply_to: {
              id: "target-1",
              sender_id: "peer-1",
              sender_name: "Peer One",
              content: "quoted secret",
              deleted_at: null,
            },
          }),
        ],
        has_more: false,
        next_cursor: null,
      })
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-reply", {
            reply_to: {
              id: "target-1",
              sender_id: "peer-1",
              sender_name: "Peer One",
              content: "",
              deleted_at: "2026-01-01T12:00:00Z",
            },
          }),
        ],
        has_more: false,
        next_cursor: null,
      })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages[0]?.replyTo?.text).toBe("quoted secret"))
    await act(async () => {
      await result.current.refetchMessages()
    })

    await waitFor(() =>
      expect(result.current.messages[0]?.replyTo).toMatchObject({
        text: "",
        deletedAt: "2026-01-01T12:00:00Z",
      })
    )
  })

  it("keeps a deleted reply quote redacted across a stale refetch while preserving other reply states", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-1", {
            created_at: "2026-01-01T10:00:00Z",
            reply_to: {
              id: "target-1",
              sender_id: "peer-1",
              sender_name: "Peer One",
              content: "cached quote text",
              deleted_at: "2026-01-01T12:00:00Z",
            },
          }),
          makeMessage("m-2", {
            created_at: "2026-01-01T10:01:00Z",
            reply_to: {
              id: "target-2",
              sender_id: "peer-1",
              sender_name: "Peer One",
              content: "intact quote",
              deleted_at: null,
            },
          }),
          makeMessage("m-3", {
            created_at: "2026-01-01T10:02:00Z",
            reply_to: null,
          }),
        ],
        has_more: false,
        next_cursor: null,
      })
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-1", {
            created_at: "2026-01-01T10:00:00Z",
            reply_to: {
              id: "target-1",
              sender_id: "peer-1",
              sender_name: "Peer One",
              content: "stale server quote",
              deleted_at: null,
            },
          }),
          makeMessage("m-2", {
            created_at: "2026-01-01T10:01:00Z",
            reply_to: {
              id: "target-2",
              sender_id: "peer-1",
              sender_name: "Peer One",
              content: "intact quote",
              deleted_at: null,
            },
          }),
          makeMessage("m-3", {
            created_at: "2026-01-01T10:02:00Z",
            reply_to: null,
          }),
        ],
        has_more: false,
        next_cursor: null,
      })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(3))
    expect(result.current.messages[0]?.replyTo?.deletedAt).toBe("2026-01-01T12:00:00Z")
    await act(async () => {
      await result.current.refetchMessages()
    })

    await waitFor(() => {
      expect(result.current.messages[0]?.replyTo).toMatchObject({
        text: "",
        deletedAt: "2026-01-01T12:00:00Z",
      })
      expect(result.current.messages[1]?.replyTo).toMatchObject({
        text: "intact quote",
        deletedAt: null,
      })
      expect(result.current.messages[2]?.replyTo).toBeNull()
    })
  })

  it("redacts a cached reply quote when an overlapping older page reports the quoted target deleted", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-overlap", {
            reply_to: {
              id: "target-old",
              sender_id: "peer-1",
              sender_name: "Peer One",
              content: "old secret",
              deleted_at: null,
            },
          }),
        ],
        has_more: true,
        next_cursor: "older-cursor",
      })
      .mockResolvedValueOnce({
        items: [
          makeMessage("m-overlap", {
            reply_to: {
              id: "target-old",
              sender_id: "peer-1",
              sender_name: "Peer One",
              content: "",
              deleted_at: "2026-01-01T12:00:00Z",
            },
          }),
        ],
        has_more: false,
        next_cursor: null,
      })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages[0]?.replyTo?.text).toBe("old secret"))
    await act(async () => {
      await result.current.handleLoadOlderMessages()
    })

    expect(result.current.messages[0]?.replyTo).toMatchObject({
      text: "",
      deletedAt: "2026-01-01T12:00:00Z",
    })
  })
})

describe("useMessengerController — live messages during the first history load", () => {
  it("keeps a message that arrived while the very first history request was in flight", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    let resolveHistory!: (page: MessagesListResponse) => void
    mocks.chatApi.getMessages.mockReturnValueOnce(
      new Promise<MessagesListResponse>((resolve) => {
        resolveHistory = resolve
      })
    )
    const queryClient = createQueryClient()
    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(resolveHistory).toBeTypeOf("function"))

    act(() => {
      queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
        items: [makeMessage("m-live", { created_at: "2026-01-01T10:05:00Z" })],
        has_more: false,
        next_cursor: null,
      })
    })
    await act(async () => {
      resolveHistory({
        items: [makeMessage("m-history", { created_at: "2026-01-01T10:00:00Z" })],
        has_more: false,
        next_cursor: null,
      })
    })

    await waitFor(() =>
      expect(result.current.messages.map((message) => message.id)).toEqual(["m-history", "m-live"])
    )
    expect(result.current.messagesError).toBe(false)
  })
})

describe("useMessengerController — send retry identity and reply/edit scoping", () => {
  it("generates a new idempotency key when retrying with an extra attachment", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.sendMessage
      .mockRejectedValueOnce(new Error("network failed"))
      .mockResolvedValueOnce(makeMessage("server-1", { content: "with files" }))

    const fileA = new File(["a"], "a.txt", { type: "text/plain" })
    const fileB = new File(["b"], "b.txt", { type: "text/plain" })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    await act(async () => {
      await result.current.handleSendMessage("with files", [fileA])
    })
    await act(async () => {
      await result.current.handleSendMessage("with files", [fileA, fileB])
    })

    expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(2)
    const firstKey = mocks.chatApi.sendMessage.mock.calls[0]?.[4]
    const secondKey = mocks.chatApi.sendMessage.mock.calls[1]?.[4]
    expect(firstKey).toBeTypeOf("string")
    expect(secondKey).toBeTypeOf("string")
    expect(secondKey).not.toBe(firstKey)
  })

  it("generates a fresh idempotency key when chat or account switches before passive effects clear retry state", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.sendMessage.mockRejectedValue(new Error("offline"))

    let triggerSendInLayout = false
    let latestController: ReturnType<typeof useMessengerController> | null = null

    function ScopeSwitchHarness({ scopeKey }: { scopeKey: string }) {
      const controller = useMessengerController()
      useLayoutEffect(() => {
        latestController = controller
      })
      useLayoutEffect(() => {
        if (triggerSendInLayout) {
          triggerSendInLayout = false
          void controller.handleSendMessage("same text", [])
        }
      }, [scopeKey, controller])
      return null
    }

    const { HookWrapper } = createHarness()
    const { rerender } = render(
      <HookWrapper>
        <ScopeSwitchHarness scopeKey="user-1:chat-1" />
      </HookWrapper>
    )
    await waitFor(() => expect(latestController?.activeChat?.id).toBe("chat-1"))

    // 1. Fail initial send in (user-1, chat-1).
    await act(async () => {
      await latestController!.handleSendMessage("same text", [])
    })
    const keyChat1 = mocks.chatApi.sendMessage.mock.calls[0]?.[4]

    // 2. Switch chatId to chat-2 and invoke send in layout phase before passive effect clears retry ref.
    mocks.paramsRef.current = { chatId: "chat-2" }
    triggerSendInLayout = true
    await act(async () => {
      rerender(
        <HookWrapper>
          <ScopeSwitchHarness scopeKey="user-1:chat-2" />
        </HookWrapper>
      )
    })
    await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(2))
    const keyChat2 = mocks.chatApi.sendMessage.mock.calls[1]?.[4]
    expect(keyChat2).not.toBe(keyChat1)

    // Establish a fresh failed attempt after chat-2's passive effect has settled.
    await act(async () => {
      await latestController!.handleSendMessage("same text", [])
    })
    const keyUser1Chat2 = mocks.chatApi.sendMessage.mock.calls[2]?.[4]

    // 3. Switch accountId to user-2 (keeping chat-2) and send in layout phase before passive effect runs.
    mocks.authUserRef.current = { ...mocks.authUserRef.current!, id: "user-2" }
    triggerSendInLayout = true
    await act(async () => {
      rerender(
        <HookWrapper>
          <ScopeSwitchHarness scopeKey="user-2:chat-2" />
        </HookWrapper>
      )
    })
    await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(4))
    const keyUser2 = mocks.chatApi.sendMessage.mock.calls[3]?.[4]
    expect(keyUser2).not.toBe(keyUser1Chat2)
  })

  it("scopes replyingTo across chat and account switches without erasing a fresh reply in the new scope", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((chatId: string) =>
      Promise.resolve({
        items: [
          makeMessage(chatId === "chat-1" ? "msg-in-chat-1" : "msg-in-chat-2", {
            chat_id: chatId,
            content: chatId === "chat-1" ? "Old quote" : "Fresh quote",
          }),
        ],
        has_more: false,
        next_cursor: null,
      })
    )

    const queryClient = createQueryClient()
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-2"], {
      items: [makeMessage("msg-in-chat-2", { chat_id: "chat-2", content: "Fresh quote" })],
      has_more: false,
      next_cursor: null,
    })

    const renderedReplyingByChat: Array<{ chatId: string | undefined; replyId: string | null }> = []
    let startReplyInLayout = false
    let latestController: ReturnType<typeof useMessengerController> | null = null

    function ReplyHarness({ scopeKey }: { scopeKey: string }) {
      const controller = useMessengerController()
      useLayoutEffect(() => {
        latestController = controller
        renderedReplyingByChat.push({
          chatId: mocks.paramsRef.current.chatId,
          replyId: controller.replyingTo?.id ?? null,
        })
      })
      useLayoutEffect(() => {
        if (startReplyInLayout) {
          startReplyInLayout = false
          controller.handleStartReply("msg-in-chat-2")
        }
      }, [scopeKey, controller])
      return null
    }

    const { HookWrapper } = createHarness(queryClient)
    const { rerender } = render(
      <HookWrapper>
        <ReplyHarness scopeKey="user-1:chat-1" />
      </HookWrapper>
    )
    await waitFor(() => expect(latestController?.messages[0]?.id).toBe("msg-in-chat-1"))

    // Start a reply in chat-1.
    act(() => {
      latestController!.handleStartReply("msg-in-chat-1")
    })
    expect(latestController!.replyingTo?.id).toBe("msg-in-chat-1")

    // Switch chat-1 -> chat-2: replyingTo must be null on the very first render of chat-2.
    renderedReplyingByChat.length = 0
    mocks.paramsRef.current = { chatId: "chat-2" }
    await act(async () => {
      rerender(
        <HookWrapper>
          <ReplyHarness scopeKey="user-1:chat-2" />
        </HookWrapper>
      )
    })
    expect(renderedReplyingByChat[0]).toEqual({ chatId: "chat-2", replyId: null })

    // Switch back chat-2 -> chat-1: old reply must NOT be revived.
    mocks.paramsRef.current = { chatId: "chat-1" }
    await act(async () => {
      rerender(
        <HookWrapper>
          <ReplyHarness scopeKey="user-1:chat-1:return" />
        </HookWrapper>
      )
    })
    expect(latestController!.replyingTo).toBeNull()

    // Start reply in (user-1, chat-1), switch account -> user-2 -> user-1: must NOT be revived.
    act(() => {
      latestController!.handleStartReply("msg-in-chat-1")
    })
    expect(latestController!.replyingTo?.id).toBe("msg-in-chat-1")
    mocks.authUserRef.current = { ...mocks.authUserRef.current!, id: "user-2" }
    await act(async () => {
      rerender(
        <HookWrapper>
          <ReplyHarness scopeKey="user-2:chat-1" />
        </HookWrapper>
      )
    })
    expect(latestController!.replyingTo).toBeNull()
    mocks.authUserRef.current = { ...mocks.authUserRef.current!, id: "user-1" }
    await act(async () => {
      rerender(
        <HookWrapper>
          <ReplyHarness scopeKey="user-1:chat-1:return-acc" />
        </HookWrapper>
      )
    })
    expect(latestController!.replyingTo).toBeNull()

    // Ensure chat-2 message is cached before switching so layout effect can start a reply for chat-2.
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-2"], {
      items: [makeMessage("msg-in-chat-2", { chat_id: "chat-2", content: "Fresh quote" })],
      has_more: false,
      next_cursor: null,
    })
    mocks.paramsRef.current = { chatId: "chat-2" }
    startReplyInLayout = true
    await act(async () => {
      rerender(
        <HookWrapper>
          <ReplyHarness scopeKey="user-1:chat-2:fresh-reply" />
        </HookWrapper>
      )
    })
    expect(latestController!.replyingTo).toEqual({
      id: "msg-in-chat-2",
      senderName: "User One",
      isMe: true,
      text: "Fresh quote",
    })
  })

  it("retires failed edit draft recovery only when session becomes non-current, not when it becomes current", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [],
      has_more: false,
      next_cursor: null,
    })

    // Part A: session starts stale, edit starts, session becomes current -> error still restores draft.
    markSessionStaleFromOtherTab()
    let rejectFirstEdit!: (error: Error) => void
    mocks.chatApi.editMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirstEdit = reject
        })
    )

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    act(() => {
      result.current.handleEditMessage("m-1", "before")
    })
    act(() => {
      result.current.setEditingMessageContent("draft while recovering session")
    })
    act(() => {
      result.current.handleSaveEdit("m-1")
    })
    await waitFor(() => expect(rejectFirstEdit).toBeTypeOf("function"))

    await act(async () => {
      restoreCurrentBrowserSession()
    })
    await act(async () => {
      rejectFirstEdit(new Error("save failed"))
    })
    await waitFor(() => expect(result.current.editingMessageId).toBe("m-1"))
    expect(result.current.editingMessageContent).toBe("draft while recovering session")

    // Part B: session is current, save edit A (gen N), cancel (gen N+1), then session turns stale (gen N+2).
    // Even if edit A fails after session turns stale, generation must move forward (never back to N).
    let rejectStaleEdit!: (error: Error) => void
    mocks.chatApi.editMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectStaleEdit = reject
        })
    )
    act(() => {
      result.current.handleSaveEdit("m-1")
    })
    await waitFor(() => expect(rejectStaleEdit).toBeTypeOf("function"))

    act(() => {
      result.current.handleCancelEdit()
    })
    await act(async () => {
      markSessionStaleFromOtherTab()
    })
    await act(async () => {
      rejectStaleEdit(new Error("late failure"))
    })
    expect(result.current.editingMessageId).toBeNull()
    expect(result.current.editingMessageContent).toBe("")
  })

  it("counts nobody as having seen an own group message while the group has no read receipts", async () => {
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [
        makeChat("group-1", {
          chat_type: "group",
          name: "Study Group",
          participants: [
            {
              id: "user-1",
              email: "a@example.com",
              full_name: "User One",
              avatar_url: null,
              is_active: true,
            },
            {
              id: "peer-1",
              email: "b@example.com",
              full_name: "Peer One",
              avatar_url: null,
              is_active: true,
            },
          ],
        }),
      ],
      has_more: false,
      next_cursor: null,
    })
    // The detail never arrives, so the listed chat (without read receipts) stays the active one.
    mocks.chatApi.getChat.mockReturnValue(new Promise(() => undefined))
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-own", { chat_id: "group-1", sender_id: "user-1" })],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    expect(result.current.messages[0]).toMatchObject({ seenByCount: 0, seenByTotal: 1 })
  })

  it("leaves the composer alone when a reply is cancelled that nobody started", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

    act(() => {
      result.current.handleCancelReply()
    })

    expect(result.current.replyingTo).toBeNull()
  })

  it("does not reopen the editor for a failed save once later edit actions closed it", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    let rejectEdit!: (error: Error) => void
    mocks.chatApi.editMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectEdit = reject
        })
    )
    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

    act(() => {
      result.current.handleEditMessage("m-1", "before")
    })
    act(() => {
      result.current.setEditingMessageContent("first draft")
    })
    act(() => {
      result.current.handleSaveEdit("m-1")
    })
    await waitFor(() => expect(rejectEdit).toBeTypeOf("function"))
    // The author starts another edit and saves it blank, which closes the editor again.
    act(() => {
      result.current.handleEditMessage("m-1", "before")
    })
    act(() => {
      result.current.setEditingMessageContent("   ")
    })
    act(() => {
      result.current.handleSaveEdit("m-1")
    })
    expect(result.current.editingMessageId).toBeNull()

    await act(async () => {
      rejectEdit(new Error("late failure"))
    })

    expect(result.current.editingMessageId).toBeNull()
    expect(result.current.editingMessageContent).toBe("")
  })

  it("initializes loading and error flags to false on the very first render before effects run", () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    const firstRenderFlags: Array<{
      isLoadingOlderMessages: boolean
      olderMessagesError: boolean
      isLoadingMoreChats: boolean
      moreChatsError: boolean
    }> = []

    function InitialRenderProbe() {
      const controller = useMessengerController()
      if (firstRenderFlags.length === 0) {
        firstRenderFlags.push({
          isLoadingOlderMessages: controller.isLoadingOlderMessages,
          olderMessagesError: controller.olderMessagesError,
          isLoadingMoreChats: controller.isLoadingMoreChats,
          moreChatsError: controller.moreChatsError,
        })
      }
      return null
    }

    const { HookWrapper } = createHarness()
    render(
      <HookWrapper>
        <InitialRenderProbe />
      </HookWrapper>
    )

    expect(firstRenderFlags[0]).toEqual({
      isLoadingOlderMessages: false,
      olderMessagesError: false,
      isLoadingMoreChats: false,
      moreChatsError: false,
    })
  })

  it("revokes attachment blob URLs only once when unmounting while a send is still pending", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    let resolveSend!: (message: Message) => void
    mocks.chatApi.sendMessage.mockImplementationOnce(
      () =>
        new Promise<Message>((resolve) => {
          resolveSend = resolve
        })
    )

    const { HookWrapper } = createHarness()
    const { result, unmount } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    const attachment = new File(["hello"], "pic.png", { type: "image/png" })
    let sendPromise!: Promise<boolean | string>
    act(() => {
      sendPromise = result.current.handleSendMessage("photo", [attachment])
    })
    await waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    expect(mocks.createObjectURL).toHaveBeenCalledTimes(1)

    unmount()
    expect(mocks.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:attachment-1")

    await act(async () => {
      resolveSend(makeMessage("server-photo", { content: "photo" }))
      await sendPromise
    })
    expect(mocks.revokeObjectURL).toHaveBeenCalledTimes(1)
  })
})

describe("useMessengerController — chat pagination, detail fetching, read receipts, and i18n", () => {
  it("skips pagination when unauthenticated, session is stale, or chat list is actively fetching", async () => {
    const queryClient = createQueryClient()
    queryClient.setQueryData<ChatsListResponse>(chatsQueryKey, {
      items: [makeChat("chat-1")],
      has_more: true,
      next_cursor: "cursor-2",
    })

    // 1. Unauthenticated (accountId === null, session current).
    mocks.authUserRef.current = null
    const { HookWrapper } = createHarness(queryClient)
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })
    await act(async () => {
      await result.current.handleLoadMoreChats()
    })
    expect(mocks.chatApi.getChats).not.toHaveBeenCalled()

    // 2. Authenticated, session stale: handleLoadMoreChats must remain a no-op while session is stale.
    await act(async () => {
      markSessionStaleFromOtherTab()
    })
    mocks.authUserRef.current = {
      id: "user-1",
      email: "user1@example.com",
      full_name: "User One",
      avatar_url: "/avatar.png",
      is_active: true,
      role: "student",
    }
    rerender()
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))
    mocks.chatApi.getChats.mockClear()

    await act(async () => {
      await result.current.handleLoadMoreChats()
    })
    expect(mocks.chatApi.getChats).not.toHaveBeenCalled()

    // 3. Session becomes current, then start a refetch so fetchStatus !== "idle".
    await act(async () => {
      restoreCurrentBrowserSession()
    })
    let resolveRefetch!: (value: ChatsListResponse) => void
    mocks.chatApi.getChats.mockImplementationOnce(
      () =>
        new Promise<ChatsListResponse>((resolve) => {
          resolveRefetch = resolve
        })
    )
    let refetchPromise!: ReturnType<typeof result.current.refetchChats>
    act(() => {
      refetchPromise = result.current.refetchChats()
    })
    await waitFor(() => expect(resolveRefetch).toBeTypeOf("function"))

    await act(async () => {
      await result.current.handleLoadMoreChats()
    })
    // Only the refetch call ran, not a cursor pagination call.
    expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRefetch({
        items: [makeChat("chat-1")],
        has_more: true,
        next_cursor: "cursor-2",
      })
      await refetchPromise
    })

    // 4. Now idle + authenticated + current session: callback updated from initial null accountId -> loads page 2.
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [makeChat("chat-2"), makeChat("chat-2")],
      has_more: true,
      next_cursor: "cursor-3",
    })
    await act(async () => {
      await result.current.handleLoadMoreChats()
    })
    expect(result.current.moreChatsError).toBe(false)
    expect(result.current.contacts.map((chat) => chat.id)).toEqual(["chat-1", "chat-2"])
    expect(result.current.hasMoreChats).toBe(true)

    // 5. Final page with has_more=false and only already-known chats succeeds without error.
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    await act(async () => {
      await result.current.handleLoadMoreChats()
    })
    expect(result.current.moreChatsError).toBe(false)
    expect(result.current.hasMoreChats).toBe(false)
  })

  it("refuses chat pagination when invoked under a stale browser session even if the session is accepted immediately afterward", async () => {
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: true,
      next_cursor: "cursor-2",
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.chatsFetching).toBe(false)
      expect(result.current.hasMoreChats).toBe(true)
    })
    mocks.chatApi.getChats.mockClear()

    await act(async () => {
      markSessionStaleFromOtherTab()
    })

    await act(async () => {
      const pending = result.current.handleLoadMoreChats()
      acceptBrowserSessionGeneration()
      await pending
    })

    expect(mocks.chatApi.getChats).not.toHaveBeenCalled()
    expect(result.current.isLoadingMoreChats).toBe(false)
  })

  it("ignores unrelated query removals, detaches after success, and isolates retiring requests", async () => {
    const queryClient = createQueryClient()
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [makeChat("chat-1")],
      has_more: true,
      next_cursor: "cursor-2",
    })
    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.hasMoreChats).toBe(true))

    // 1. Removing an unrelated query must NOT abort an in-flight chat page request.
    let capturedSignal!: AbortSignal
    let resolvePage2!: (value: ChatsListResponse) => void
    mocks.chatApi.getChats.mockImplementationOnce(
      (_cursor?: string, _limit?: number, signal?: AbortSignal) => {
        capturedSignal = signal!
        return new Promise<ChatsListResponse>((resolve) => {
          resolvePage2 = resolve
        })
      }
    )
    queryClient.setQueryData(["unrelated-key"], { ok: true })

    let page2Request!: Promise<void>
    act(() => {
      page2Request = result.current.handleLoadMoreChats()
    })
    await waitFor(() => expect(resolvePage2).toBeTypeOf("function"))

    act(() => {
      queryClient.removeQueries({ queryKey: ["unrelated-key"] })
    })
    expect(capturedSignal.aborted).toBe(false)

    await act(async () => {
      resolvePage2({
        items: [makeChat("chat-2")],
        has_more: true,
        next_cursor: "cursor-3",
      })
      await page2Request
    })
    expect(result.current.contacts.map((chat) => chat.id)).toEqual(["chat-1", "chat-2"])

    // After success, removing the chats query must NOT abort the already-completed request's signal.
    act(() => {
      queryClient.removeQueries({ queryKey: chatsQueryKey })
    })
    expect(capturedSignal.aborted).toBe(false)

    // 2. Removing the chats query while pagination is in flight retires cleanly (moreChatsError stays false),
    // and settling that retired request later must NOT clear isLoadingMoreChats of a newer pagination request.
    let resolveRetired!: (value: ChatsListResponse) => void
    let resolveNewer!: (value: ChatsListResponse) => void
    let nextInitialCursor = "cursor-a"
    mocks.chatApi.getChats.mockImplementation((cursor?: string) => {
      if (cursor === "cursor-a") {
        return new Promise<ChatsListResponse>((resolve) => {
          resolveRetired = resolve
        })
      }
      if (cursor === "cursor-b") {
        return new Promise<ChatsListResponse>((resolve) => {
          resolveNewer = resolve
        })
      }
      return Promise.resolve({
        items: [makeChat("chat-1")],
        has_more: true,
        next_cursor: nextInitialCursor,
      })
    })
    await act(async () => {
      await result.current.refetchChats()
    })
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    let retiredRequest!: Promise<void>
    act(() => {
      retiredRequest = result.current.handleLoadMoreChats()
    })
    await waitFor(() => expect(resolveRetired).toBeTypeOf("function"))

    nextInitialCursor = "cursor-b"
    act(() => {
      queryClient.removeQueries({ queryKey: chatsQueryKey })
    })
    expect(result.current.isLoadingMoreChats).toBe(false)
    expect(result.current.moreChatsError).toBe(false)

    // Re-populate the chats query (idle) and start a second pagination request while the retired promise is still unresolved.
    await act(async () => {
      await result.current.refetchChats()
    })
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    let newerRequest!: Promise<void>
    act(() => {
      newerRequest = result.current.handleLoadMoreChats()
    })
    await waitFor(() => expect(resolveNewer).toBeTypeOf("function"))
    expect(result.current.isLoadingMoreChats).toBe(true)

    await act(async () => {
      resolveRetired({
        items: [makeChat("chat-stale")],
        has_more: false,
        next_cursor: null,
      })
      await retiredRequest
    })
    // Settling the retired request must NOT clear the active newer request's loading flag.
    expect(result.current.isLoadingMoreChats).toBe(true)

    await act(async () => {
      resolveNewer({
        items: [makeChat("chat-fresh")],
        has_more: false,
        next_cursor: null,
      })
      await newerRequest
    })
    expect(result.current.isLoadingMoreChats).toBe(false)
    expect(result.current.contacts.map((chat) => chat.id)).toEqual(["chat-1", "chat-fresh"])
  })

  it("releases its cache listener as soon as a pending chat page request is abandoned", async () => {
    const queryClient = createQueryClient()
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [makeChat("chat-1")],
      has_more: true,
      next_cursor: "cursor-2",
    })
    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.hasMoreChats).toBe(true))

    // A transport that never answers must not keep the listener alive.
    mocks.chatApi.getChats.mockImplementationOnce(
      () => new Promise<ChatsListResponse>(() => undefined)
    )
    const cache = queryClient.getQueryCache()
    const subscribe = cache.subscribe.bind(cache)
    const releases: number[] = []
    vi.spyOn(cache, "subscribe").mockImplementation((listener) => {
      const unsubscribe = subscribe(listener)
      const index = releases.push(0) - 1
      return () => {
        releases[index] = (releases[index] ?? 0) + 1
        unsubscribe()
      }
    })

    act(() => {
      void result.current.handleLoadMoreChats()
    })
    await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(2))
    expect(releases).toEqual([0])

    act(() => {
      queryClient.removeQueries({ queryKey: chatsQueryKey })
    })

    expect(releases).toEqual([1])
    expect(result.current.isLoadingMoreChats).toBe(false)
  })

  it("rejects a paginated chat page when the cached list was replaced in place meanwhile", async () => {
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [makeChat("chat-1")],
      has_more: true,
      next_cursor: "cursor-2",
    })
    const queryClient = createQueryClient()
    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.hasMoreChats).toBe(true))

    let resolvePage!: (value: ChatsListResponse) => void
    mocks.chatApi.getChats.mockImplementationOnce(
      () =>
        new Promise<ChatsListResponse>((resolve) => {
          resolvePage = resolve
        })
    )
    let pageRequest!: Promise<void>
    act(() => {
      pageRequest = result.current.handleLoadMoreChats()
    })
    await waitFor(() => expect(resolvePage).toBeTypeOf("function"))

    act(() => {
      queryClient
        .getQueryCache()
        .find({ queryKey: chatsQueryKey, exact: true })!
        .setState({
          data: { items: [makeChat("chat-restored")], has_more: true, next_cursor: "cursor-2" },
        })
    })
    await act(async () => {
      resolvePage({ items: [makeChat("chat-2")], has_more: false, next_cursor: null })
      await pageRequest
    })

    expect(result.current.moreChatsError).toBe(true)
    expect(result.current.contacts.map((chat) => chat.id)).toEqual(["chat-restored"])
  })

  it("rejects a paginated chat page when a chat list refetch starts while pagination is in flight", async () => {
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [makeChat("chat-1")],
      has_more: true,
      next_cursor: "cursor-2",
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.hasMoreChats).toBe(true))

    let resolvePagination!: (value: ChatsListResponse) => void
    let resolveRefetch!: (value: ChatsListResponse) => void
    mocks.chatApi.getChats
      .mockImplementationOnce(
        () =>
          new Promise<ChatsListResponse>((resolve) => {
            resolvePagination = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<ChatsListResponse>((resolve) => {
            resolveRefetch = resolve
          })
      )

    let pageRequest!: Promise<void>
    act(() => {
      pageRequest = result.current.handleLoadMoreChats()
    })
    await waitFor(() => expect(resolvePagination).toBeTypeOf("function"))

    let refetchPromise!: ReturnType<typeof result.current.refetchChats>
    act(() => {
      refetchPromise = result.current.refetchChats()
    })
    await waitFor(() => expect(resolveRefetch).toBeTypeOf("function"))

    await act(async () => {
      resolvePagination({
        items: [makeChat("chat-stale")],
        has_more: false,
        next_cursor: null,
      })
      await pageRequest
    })
    expect(result.current.moreChatsError).toBe(true)
    expect(result.current.contacts.map((chat) => chat.id)).toEqual(["chat-1"])

    await act(async () => {
      resolveRefetch({
        items: [makeChat("chat-1")],
        has_more: false,
        next_cursor: null,
      })
      await refetchPromise
    })
  })

  it("skips chat detail fetch for a listed direct chat and fetches detail with receipt tie-breaking for a listed group", async () => {
    const groupInList = makeChat("group-1", {
      chat_type: "group",
      name: "Study Group",
      read_receipts: [{ user_id: "peer-1", last_read_at: "2026-01-01T10:00:00Z" }],
    })
    const directInList = makeChat("dm-1", { chat_type: "dm" })

    // Put group FIRST and direct SECOND so finding the wrong entry would flip detailNeeded.
    mocks.paramsRef.current = {}
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupInList, directInList],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.contacts).toHaveLength(2))
    mocks.chatApi.getChat.mockClear()

    mocks.paramsRef.current = { chatId: "dm-1" }
    rerender()
    await waitFor(() => expect(result.current.activeChat?.id).toBe("dm-1"))
    expect(mocks.chatApi.getChat).not.toHaveBeenCalled()

    // Now switch to the listed group chat: detail MUST be fetched, and an equal read timestamp
    // in a different ISO format keeps the existing list entry's string representation.
    mocks.chatApi.getChat.mockResolvedValue({
      ...groupInList,
      read_receipts: [
        { user_id: "peer-1", last_read_at: "2026-01-01T10:00:00.000Z" },
        { user_id: "peer-2", last_read_at: "2026-01-01T11:00:00Z" },
      ],
    })
    mocks.paramsRef.current = { chatId: "group-1" }
    rerender()

    await waitFor(() => expect(result.current.activeChat?.read_receipts).toHaveLength(2))
    expect(result.current.activeChat?.read_receipts).toEqual([
      { user_id: "peer-1", last_read_at: "2026-01-01T10:00:00Z" },
      { user_id: "peer-2", last_read_at: "2026-01-01T11:00:00Z" },
    ])
  })

  it("loads both messenger and common i18n namespaces on demand for confirmation dialogs", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })

    const lazyI18n = createLazyI18n({
      messenger: enMessenger,
      common: enCommon,
    })

    const queryClient = createQueryClient()
    const LazyWrapper = ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={lazyI18n}>
        <CampusTimezoneProvider timeZone="UTC">
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </CampusTimezoneProvider>
      </I18nextProvider>
    )

    const { result } = renderHook(() => useMessengerController(), { wrapper: LazyWrapper })
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    act(() => {
      result.current.handleDeleteMessage("m-1")
    })

    expect(result.current.confirmDialog?.title).toBe(enMessenger.deleteMessageTitle)
    expect(result.current.confirmDialog?.confirmText).toBe(enCommon.buttons.delete)
  })

  it("aborts in-flight chat pagination and starts a fresh request after a same-account epoch change", async () => {
    const queryClient = createQueryClient()
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [makeChat("chat-1")],
      has_more: true,
      next_cursor: "cursor-2",
    })
    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.chatsFetching).toBe(false)
      expect(result.current.hasMoreChats).toBe(true)
    })
    mocks.chatApi.getChats.mockClear()

    let firstSignal: AbortSignal | undefined
    let secondSignal: AbortSignal | undefined
    let resolveFirstPage!: (value: ChatsListResponse) => void
    let resolveSecondPage!: (value: ChatsListResponse) => void
    mocks.chatApi.getChats
      .mockImplementationOnce((_cursor?: string, _limit?: number, signal?: AbortSignal) => {
        firstSignal = signal
        return new Promise<ChatsListResponse>((resolve) => {
          resolveFirstPage = resolve
        })
      })
      .mockImplementationOnce((_cursor?: string, _limit?: number, signal?: AbortSignal) => {
        secondSignal = signal
        return new Promise<ChatsListResponse>((resolve) => {
          resolveSecondPage = resolve
        })
      })

    let firstRequest!: Promise<void>
    act(() => {
      firstRequest = result.current.handleLoadMoreChats()
    })
    await waitFor(() => expect(resolveFirstPage).toBeTypeOf("function"))
    expect(firstSignal?.aborted).toBe(false)
    expect(result.current.isLoadingMoreChats).toBe(true)

    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })

    expect(firstSignal?.aborted).toBe(true)
    expect(result.current.isLoadingMoreChats).toBe(false)

    let secondRequest!: Promise<void>
    act(() => {
      secondRequest = result.current.handleLoadMoreChats()
    })
    expect(secondRequest).not.toBe(firstRequest)
    await waitFor(() => expect(resolveSecondPage).toBeTypeOf("function"))
    expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(2)
    expect(secondSignal?.aborted).toBe(false)

    await act(async () => {
      resolveFirstPage({
        items: [makeChat("chat-stale")],
        has_more: false,
        next_cursor: null,
      })
      await firstRequest
    })
    await act(async () => {
      resolveSecondPage({
        items: [makeChat("chat-2")],
        has_more: false,
        next_cursor: null,
      })
      await secondRequest
    })

    expect(result.current.contacts.map((chat) => chat.id)).toEqual(["chat-1", "chat-2"])
    expect(result.current.isLoadingMoreChats).toBe(false)
  })

  it("aborts in-flight older message loading and starts a fresh request after a same-account epoch change", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValueOnce({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValueOnce({
      items: [makeMessage("m-2", { created_at: "2026-01-01T10:05:00Z" })],
      has_more: true,
      next_cursor: "older-cursor",
    })
    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages).toHaveLength(1)
      expect(result.current.hasMoreMessages).toBe(true)
    })
    mocks.chatApi.getMessages.mockClear()

    let firstSignal: AbortSignal | undefined
    let secondSignal: AbortSignal | undefined
    let resolveFirstPage!: (value: MessagesListResponse) => void
    let resolveSecondPage!: (value: MessagesListResponse) => void
    mocks.chatApi.getMessages
      .mockImplementationOnce(
        (_chatId: string, _cursor?: string, _limit?: number, signal?: AbortSignal) => {
          firstSignal = signal
          return new Promise<MessagesListResponse>((resolve) => {
            resolveFirstPage = resolve
          })
        }
      )
      .mockImplementationOnce(
        (_chatId: string, _cursor?: string, _limit?: number, signal?: AbortSignal) => {
          secondSignal = signal
          return new Promise<MessagesListResponse>((resolve) => {
            resolveSecondPage = resolve
          })
        }
      )

    let firstRequest!: Promise<void>
    act(() => {
      firstRequest = result.current.handleLoadOlderMessages()
    })
    expect(resolveFirstPage).toBeTypeOf("function")
    expect(firstSignal?.aborted).toBe(false)
    expect(result.current.isLoadingOlderMessages).toBe(true)

    await act(async () => {
      invalidateSessionEpoch()
      await Promise.resolve()
    })

    expect(firstSignal?.aborted).toBe(true)
    expect(result.current.isLoadingOlderMessages).toBe(false)

    let secondRequest!: Promise<void>
    act(() => {
      secondRequest = result.current.handleLoadOlderMessages()
    })
    expect(secondRequest).not.toBe(firstRequest)
    expect(resolveSecondPage).toBeTypeOf("function")
    expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(2)
    expect(secondSignal?.aborted).toBe(false)

    await act(async () => {
      resolveFirstPage({
        items: [makeMessage("m-stale", { created_at: "2026-01-01T09:59:00Z" })],
        has_more: false,
        next_cursor: null,
      })
      await firstRequest
    })
    await act(async () => {
      resolveSecondPage({
        items: [makeMessage("m-1", { created_at: "2026-01-01T10:00:00Z" })],
        has_more: false,
        next_cursor: null,
      })
      await secondRequest
    })

    expect(result.current.messages.map((message) => message.id)).toEqual(["m-1", "m-2"])
    expect(result.current.isLoadingOlderMessages).toBe(false)
  })
})
