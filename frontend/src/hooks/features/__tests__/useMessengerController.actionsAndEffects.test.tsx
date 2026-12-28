import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react"
import { notifyManager, QueryClient } from "@tanstack/react-query"
import { Suspense, use, useLayoutEffect, useRef, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enMessenger from "@/i18n/locales/en/messenger.json"
import type { ChatsListResponse, Message, MessagesListResponse, PresenceStatus } from "@/api/chat"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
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
    } as {
      id: string
      email: string
      full_name: string
      avatar_url: string | null
      is_active: boolean
      role: string
    } | null,
  },
  presenceMapRef: { current: {} as Record<string, PresenceStatus> },
  isConnectedRef: { current: true },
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
    presenceMap: mocks.presenceMapRef.current,
    isConnected: mocks.isConnectedRef.current,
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

const createQueryClient = (gcTime = 60_000) =>
  new QueryClient({
    defaultOptions: {
      queries: { gcTime },
    },
  })

const createHarness = (queryClient = createQueryClient()) =>
  createControllerHarness(queryClient, { withEnglishI18n: true })

const flushQueryNotifications = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve)
    })
  })

const startPendingQuery = (queryClient: QueryClient, queryKey: readonly unknown[]) => {
  let capturedSignal: AbortSignal | undefined
  let resolveFetch: ((value: unknown) => void) | undefined
  const promise = queryClient
    .fetchQuery({
      queryKey,
      queryFn: ({ signal }) => {
        capturedSignal = signal
        return new Promise((resolve) => {
          resolveFetch = resolve
        })
      },
    })
    .catch(() => undefined)
  return {
    getSignal: () => capturedSignal,
    finish: (value: unknown = null) => resolveFetch?.(value),
    promise,
  }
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
  mocks.presenceMapRef.current = {}
  mocks.isConnectedRef.current = true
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
  mocks.chatApi.clearChat.mockResolvedValue({ status: "ok" })
  mocks.chatApi.deleteChat.mockResolvedValue({ status: "ok" })
  mocks.chatApi.editMessage.mockResolvedValue(makeMessage("m-1", { content: "edited" }))
  mocks.chatApi.deleteMessage.mockResolvedValue({ status: "ok" })
  mocks.chatApi.addReaction.mockResolvedValue({ status: "ok" })
  mocks.chatApi.removeReaction.mockResolvedValue({ status: "ok" })
  mocks.chatApi.forwardMessages.mockResolvedValue([makeMessage("m-fwd", { chat_id: "chat-dest" })])
  mocks.chatApi.removeParticipant.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  vi.restoreAllMocks()
  cleanup()
  restoreCurrentBrowserSession()
  await Promise.resolve()
})

describe("useMessengerController — forward invalidation and optimistic query cancellation", () => {
  it("invalidates only the destination chat messages and chats list after forwarding a message", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    const initialChats: ChatsListResponse = {
      items: [makeChat("chat-1"), makeChat("chat-dest")],
      has_more: false,
      next_cursor: null,
    }
    const refreshedChats: ChatsListResponse = {
      items: [
        makeChat("chat-1"),
        makeChat("chat-dest", {
          last_message: makeMessage("m-fwd", { chat_id: "chat-dest", content: "forwarded copy" }),
        }),
      ],
      has_more: false,
      next_cursor: null,
    }
    mocks.chatApi.getChats.mockResolvedValueOnce(initialChats).mockResolvedValueOnce(refreshedChats)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1", { content: "original" })],
      has_more: false,
      next_cursor: null,
    })

    const queryClient = createQueryClient()
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-dest"], {
      items: [],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-other"], {
      items: [],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData(["unrelated"], { untouched: true })

    const { HookWrapper } = createHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))
    mocks.chatApi.getChats.mockClear()

    act(() => {
      result.current.handleStartForward("m-1")
    })
    act(() => {
      result.current.handleForwardToChat("chat-dest")
    })

    await waitFor(() =>
      expect(result.current.contacts.find((c) => c.id === "chat-dest")?.lastMessage).toBe(
        "forwarded copy"
      )
    )
    expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryState(["messages", "chat-dest"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["messages", "chat-other"])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["unrelated"])?.isInvalidated).toBe(false)
  })

  it("cancels only the target chat messages and chats queries when clearing a chat and resets confirm dialog", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    const chatList: ChatsListResponse = {
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    }
    mocks.chatApi.getChats.mockResolvedValue(chatList)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1")],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    let messagesSignal: AbortSignal | undefined
    let resolveMessagesRefetch: ((value: MessagesListResponse) => void) | undefined
    mocks.chatApi.getMessages.mockImplementationOnce(
      (_chatId: string, _cursor?: string, _limit?: number, signal?: AbortSignal) => {
        messagesSignal = signal
        return new Promise<MessagesListResponse>((resolve) => {
          resolveMessagesRefetch = resolve
        })
      }
    )

    let chatsSignal: AbortSignal | undefined
    let resolveChatsRefetch: ((value: ChatsListResponse) => void) | undefined
    mocks.chatApi.getChats.mockImplementationOnce(
      (_cursor?: string, _limit?: number, signal?: AbortSignal) => {
        chatsSignal = signal
        return new Promise<ChatsListResponse>((resolve) => {
          resolveChatsRefetch = resolve
        })
      }
    )

    let pendingMessagesRefetch!: ReturnType<typeof result.current.refetchMessages>
    let pendingChatsRefetch!: ReturnType<typeof result.current.refetchChats>
    act(() => {
      pendingMessagesRefetch = result.current.refetchMessages()
      pendingChatsRefetch = result.current.refetchChats()
    })
    const otherMessages = startPendingQuery(queryClient, ["messages", "chat-2"])
    const unrelated = startPendingQuery(queryClient, ["unrelated"])

    await waitFor(() => {
      expect(messagesSignal).toBeDefined()
      expect(chatsSignal).toBeDefined()
      expect(otherMessages.getSignal()).toBeDefined()
      expect(unrelated.getSignal()).toBeDefined()
    })

    act(() => {
      result.current.handleClearChat()
    })
    expect(result.current.confirmDialog?.confirmText).toBe(enCommon.buttons.clear)
    expect(result.current.confirmDialog?.cancelText).toBe(enCommon.buttons.cancel)

    let resolveClear!: (value: { status: string }) => void
    mocks.chatApi.clearChat.mockImplementationOnce(
      () =>
        new Promise<{ status: string }>((resolve) => {
          resolveClear = resolve
        })
    )

    act(() => {
      result.current.confirmDialog?.onConfirm()
    })
    expect(result.current.confirmDialog).toBeNull()

    await waitFor(() => expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1"))
    expect(messagesSignal?.aborted).toBe(true)
    expect(chatsSignal?.aborted).toBe(true)
    expect(otherMessages.getSignal()?.aborted).toBe(false)
    expect(unrelated.getSignal()?.aborted).toBe(false)

    await act(async () => {
      resolveClear({ status: "ok" })
      resolveMessagesRefetch?.({ items: [], has_more: false, next_cursor: null })
      resolveChatsRefetch?.(chatList)
      otherMessages.finish({ items: [], has_more: false, next_cursor: null })
      unrelated.finish({ ok: true })
      await Promise.all([
        pendingMessagesRefetch,
        pendingChatsRefetch,
        otherMessages.promise,
        unrelated.promise,
      ])
    })
  })

  it("cancels only the chats query on deleteChat and closes the chat menu only when the session stays current", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    const chatList: ChatsListResponse = {
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    }
    mocks.chatApi.getChats.mockResolvedValue(chatList)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1")],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result, unmount } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    await waitFor(() => expect(result.current.chatsFetching).toBe(false))

    let chatsSignal: AbortSignal | undefined
    let resolveChatsRefetch: ((value: ChatsListResponse) => void) | undefined
    mocks.chatApi.getChats.mockImplementationOnce(
      (_cursor?: string, _limit?: number, signal?: AbortSignal) => {
        chatsSignal = signal
        return new Promise<ChatsListResponse>((resolve) => {
          resolveChatsRefetch = resolve
        })
      }
    )

    let pendingChatsRefetch!: ReturnType<typeof result.current.refetchChats>
    act(() => {
      result.current.setShowChatMenu(true)
      pendingChatsRefetch = result.current.refetchChats()
    })
    const unrelated = startPendingQuery(queryClient, ["unrelated"])

    await waitFor(() => {
      expect(chatsSignal).toBeDefined()
      expect(unrelated.getSignal()).toBeDefined()
    })

    act(() => {
      result.current.handleDeleteChat()
    })
    expect(result.current.confirmDialog?.confirmText).toBe(enCommon.buttons.delete)
    expect(result.current.confirmDialog?.cancelText).toBe(enCommon.buttons.cancel)

    act(() => {
      result.current.confirmDialog?.onConfirm()
    })
    expect(result.current.confirmDialog).toBeNull()

    await waitFor(() => expect(result.current.showChatMenu).toBe(false))
    expect(chatsSignal?.aborted).toBe(true)
    expect(unrelated.getSignal()?.aborted).toBe(false)
    expect(
      queryClient
        .getQueryData<ChatsListResponse>(["chats"])
        ?.items.some((chat) => chat.id === "chat-1")
    ).toBe(false)

    await act(async () => {
      resolveChatsRefetch?.(chatList)
      unrelated.finish({ ok: true })
      await Promise.all([pendingChatsRefetch, unrelated.promise])
    })
    unmount()

    // Now delete a chat whose session retires before deleteChat resolves: menu must remain open.
    mocks.paramsRef.current = { chatId: "chat-2" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-2", { chat_id: "chat-2" })],
      has_more: false,
      next_cursor: null,
    })
    let resolveDelete!: (value: { status: string }) => void
    mocks.chatApi.deleteChat.mockImplementationOnce(
      () =>
        new Promise<{ status: string }>((resolve) => {
          resolveDelete = resolve
        })
    )

    const retiredHarness = createHarness()
    const retiredView = renderHook(() => useMessengerController(), {
      wrapper: retiredHarness.HookWrapper,
    })
    await waitFor(() => expect(retiredView.result.current.messages).toHaveLength(1))

    act(() => {
      retiredView.result.current.setShowChatMenu(true)
      retiredView.result.current.handleDeleteChat()
    })
    act(() => {
      retiredView.result.current.confirmDialog?.onConfirm()
    })
    await waitFor(() => expect(resolveDelete).toBeTypeOf("function"))

    await act(async () => {
      markSessionStaleFromOtherTab()
    })
    await act(async () => {
      resolveDelete({ status: "ok" })
    })
    expect(retiredView.result.current.showChatMenu).toBe(true)
  })

  it("cancels only the target chat messages query when editing a message", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1", { content: "original" })],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    let messagesSignal: AbortSignal | undefined
    let resolveMessagesRefetch: ((value: MessagesListResponse) => void) | undefined
    mocks.chatApi.getMessages.mockImplementationOnce(
      (_chatId: string, _cursor?: string, _limit?: number, signal?: AbortSignal) => {
        messagesSignal = signal
        return new Promise<MessagesListResponse>((resolve) => {
          resolveMessagesRefetch = resolve
        })
      }
    )

    let pendingMessagesRefetch!: ReturnType<typeof result.current.refetchMessages>
    act(() => {
      pendingMessagesRefetch = result.current.refetchMessages()
    })
    const otherMessages = startPendingQuery(queryClient, ["messages", "chat-2"])
    const unrelated = startPendingQuery(queryClient, ["unrelated"])

    await waitFor(() => {
      expect(messagesSignal).toBeDefined()
      expect(otherMessages.getSignal()).toBeDefined()
      expect(unrelated.getSignal()).toBeDefined()
    })

    act(() => {
      result.current.handleEditMessage("m-1", "original")
    })
    act(() => {
      result.current.setEditingMessageContent("updated")
    })
    act(() => {
      result.current.handleSaveEdit("m-1")
    })

    await waitFor(() =>
      expect(mocks.chatApi.editMessage).toHaveBeenCalledWith("chat-1", "m-1", "updated")
    )
    expect(messagesSignal?.aborted).toBe(true)
    expect(otherMessages.getSignal()?.aborted).toBe(false)
    expect(unrelated.getSignal()?.aborted).toBe(false)

    await act(async () => {
      resolveMessagesRefetch?.({ items: [], has_more: false, next_cursor: null })
      otherMessages.finish({ items: [], has_more: false, next_cursor: null })
      unrelated.finish({ ok: true })
      await Promise.all([pendingMessagesRefetch, otherMessages.promise, unrelated.promise])
    })
  })

  it("cancels only the target chat messages query when deleting a message and resets confirm dialog", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1")],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    let messagesSignal: AbortSignal | undefined
    let resolveMessagesRefetch: ((value: MessagesListResponse) => void) | undefined
    mocks.chatApi.getMessages.mockImplementationOnce(
      (_chatId: string, _cursor?: string, _limit?: number, signal?: AbortSignal) => {
        messagesSignal = signal
        return new Promise<MessagesListResponse>((resolve) => {
          resolveMessagesRefetch = resolve
        })
      }
    )

    let pendingMessagesRefetch!: ReturnType<typeof result.current.refetchMessages>
    act(() => {
      pendingMessagesRefetch = result.current.refetchMessages()
    })
    const otherMessages = startPendingQuery(queryClient, ["messages", "chat-2"])
    const unrelated = startPendingQuery(queryClient, ["unrelated"])

    await waitFor(() => {
      expect(messagesSignal).toBeDefined()
      expect(otherMessages.getSignal()).toBeDefined()
      expect(unrelated.getSignal()).toBeDefined()
    })

    act(() => {
      result.current.handleDeleteMessage("m-1")
    })
    expect(result.current.confirmDialog?.confirmText).toBe(enCommon.buttons.delete)
    expect(result.current.confirmDialog?.cancelText).toBe(enCommon.buttons.cancel)

    act(() => {
      result.current.confirmDialog?.onConfirm()
    })
    expect(result.current.confirmDialog).toBeNull()

    await waitFor(() => expect(mocks.chatApi.deleteMessage).toHaveBeenCalledWith("chat-1", "m-1"))
    expect(messagesSignal?.aborted).toBe(true)
    expect(otherMessages.getSignal()?.aborted).toBe(false)
    expect(unrelated.getSignal()?.aborted).toBe(false)

    await act(async () => {
      resolveMessagesRefetch?.({ items: [], has_more: false, next_cursor: null })
      otherMessages.finish({ items: [], has_more: false, next_cursor: null })
      unrelated.finish({ ok: true })
      await Promise.all([pendingMessagesRefetch, otherMessages.promise, unrelated.promise])
    })
  })

  it("cancels only the target chat messages query when toggling a reaction", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1")],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    let messagesSignal: AbortSignal | undefined
    let resolveMessagesRefetch: ((value: MessagesListResponse) => void) | undefined
    mocks.chatApi.getMessages.mockImplementationOnce(
      (_chatId: string, _cursor?: string, _limit?: number, signal?: AbortSignal) => {
        messagesSignal = signal
        return new Promise<MessagesListResponse>((resolve) => {
          resolveMessagesRefetch = resolve
        })
      }
    )

    let pendingMessagesRefetch!: ReturnType<typeof result.current.refetchMessages>
    act(() => {
      pendingMessagesRefetch = result.current.refetchMessages()
    })
    const otherMessages = startPendingQuery(queryClient, ["messages", "chat-2"])
    const unrelated = startPendingQuery(queryClient, ["unrelated"])

    await waitFor(() => {
      expect(messagesSignal).toBeDefined()
      expect(otherMessages.getSignal()).toBeDefined()
      expect(unrelated.getSignal()).toBeDefined()
    })

    act(() => {
      result.current.handleToggleReaction("m-1", "👍")
    })

    await waitFor(() =>
      expect(mocks.chatApi.addReaction).toHaveBeenCalledWith("chat-1", "m-1", "👍")
    )
    expect(messagesSignal?.aborted).toBe(true)
    expect(otherMessages.getSignal()?.aborted).toBe(false)
    expect(unrelated.getSignal()?.aborted).toBe(false)

    await act(async () => {
      resolveMessagesRefetch?.({ items: [], has_more: false, next_cursor: null })
      otherMessages.finish({ items: [], has_more: false, next_cursor: null })
      unrelated.finish({ ok: true })
      await Promise.all([pendingMessagesRefetch, otherMessages.promise, unrelated.promise])
    })
  })
})

describe("useMessengerController — dialog error resets and leave-group confirmation", () => {
  it("keeps create-chat, forward, and group-action errors visible while open and resets them when closed", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1", { chat_type: "group", name: "Study Group" })],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1"), makeMessage("m-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.createChat.mockRejectedValueOnce(new Error("create failed"))
    mocks.chatApi.forwardMessages.mockRejectedValueOnce(new Error("forward failed"))
    mocks.chatApi.renameChat.mockRejectedValueOnce(new Error("rename failed"))

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(2))

    // 1. New chat modal: error present before opening stays visible while open, clears on close.
    act(() => {
      result.current.handleCreateChat("peer-9")
    })
    await waitFor(() => expect(result.current.chatError).toBe(enMessenger.error.actionFailed))

    act(() => {
      result.current.setIsNewChatModalOpen(true)
    })
    await flushQueryNotifications()
    expect(result.current.chatError).toBe(enMessenger.error.actionFailed)

    act(() => {
      result.current.setIsNewChatModalOpen(false)
    })
    await flushQueryNotifications()
    expect(result.current.chatError).toBeNull()

    // 2. Forward modal: error stays visible when switching to another non-null source message, clears on close.
    act(() => {
      result.current.handleStartForward("m-1")
    })
    act(() => {
      result.current.handleForwardToChat("chat-2")
    })
    await waitFor(() => expect(result.current.forwardError).toBe(enMessenger.error.actionFailed))

    act(() => {
      result.current.handleStartForward("m-2")
    })
    await flushQueryNotifications()
    expect(result.current.forwardSourceMessageId).toBe("m-2")
    expect(result.current.forwardError).toBe(enMessenger.error.actionFailed)

    act(() => {
      result.current.handleCancelForward()
    })
    await flushQueryNotifications()
    expect(result.current.forwardSourceMessageId).toBeNull()
    expect(result.current.forwardError).toBeNull()

    // 3. Group info panel: error present before opening stays visible while open, clears on close.
    act(() => {
      result.current.handleRenameGroup("Renamed Group")
    })
    await waitFor(() =>
      expect(result.current.groupActionError).toBe(enMessenger.error.actionFailed)
    )

    act(() => {
      result.current.setShowGroupInfo(true)
    })
    await flushQueryNotifications()
    expect(result.current.groupActionError).toBe(enMessenger.error.actionFailed)

    act(() => {
      result.current.setShowGroupInfo(false)
    })
    await flushQueryNotifications()
    expect(result.current.groupActionError).toBeNull()
  })

  it("uses localized leave-group and cancel labels when removing oneself from a group", async () => {
    mocks.paramsRef.current = { chatId: "group-1" }
    const groupChat = makeChat("group-1", { chat_type: "group", name: "Lab Team" })
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(groupChat)

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.activeChat?.id).toBe("group-1"))

    act(() => {
      result.current.handleRemoveMember("user-1")
    })
    expect(result.current.confirmDialog?.confirmText).toBe(enMessenger.leaveGroup)
    expect(result.current.confirmDialog?.cancelText).toBe(enCommon.buttons.cancel)

    act(() => {
      result.current.confirmDialog?.onConfirm()
    })
    expect(result.current.confirmDialog).toBeNull()
    await waitFor(() =>
      expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "user-1")
    )
  })
})

describe("useMessengerController — read receipts and reconnect recovery", () => {
  it("does not fire an extra markRead via message growth when switching to a chat with more messages", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((chatId: string) =>
      Promise.resolve({
        items:
          chatId === "chat-1"
            ? [makeMessage("m-1", { chat_id: "chat-1", sender_id: "peer-chat-1" })]
            : [
                makeMessage("m-2a", { chat_id: "chat-2", sender_id: "peer-chat-2" }),
                makeMessage("m-2b", {
                  chat_id: "chat-2",
                  sender_id: "peer-chat-2",
                  created_at: "2026-01-01T10:05:00Z",
                }),
              ],
        has_more: false,
        next_cursor: null,
      })
    )

    const queryClient = createQueryClient()
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-2"], {
      items: [
        makeMessage("m-2a", { chat_id: "chat-2", sender_id: "peer-chat-2" }),
        makeMessage("m-2b", {
          chat_id: "chat-2",
          sender_id: "peer-chat-2",
          created_at: "2026-01-01T10:05:00Z",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness(queryClient)
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    mocks.chatApi.markRead.mockClear()

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()

    await waitFor(() => expect(result.current.messages).toHaveLength(2))
    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-2"))
    expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1)
  })

  it("refetches messages only after reconnecting, not when staying connected across chat switches", async () => {
    mocks.isConnectedRef.current = true
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1")],
      has_more: false,
      next_cursor: null,
    })

    const queryClient = createQueryClient()
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-2"], {
      items: [makeMessage("m-2", { chat_id: "chat-2" })],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness(queryClient)
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    mocks.chatApi.getMessages.mockClear()

    // Staying connected while switching to a fresh cached chat must not trigger a reconnect refetch.
    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    expect(result.current.messages[0]?.id).toBe("m-2")
    expect(mocks.chatApi.getMessages).not.toHaveBeenCalled()

    // Disconnecting must not refetch either.
    mocks.isConnectedRef.current = false
    rerender()
    expect(mocks.chatApi.getMessages).not.toHaveBeenCalled()

    // Reconnecting must refetch the open chat's messages.
    mocks.isConnectedRef.current = true
    rerender()
    await waitFor(() => expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(1))
    expect(mocks.chatApi.getMessages).toHaveBeenCalledWith(
      "chat-2",
      undefined,
      50,
      expect.anything()
    )
  })
})

describe("useMessengerController — send message, optimistic ids, and reply scoping", () => {
  it("returns false when sending with no selected chat and uses an empty avatar string when user avatar is null", async () => {
    mocks.paramsRef.current = {}
    mocks.authUserRef.current = {
      ...mocks.authUserRef.current!,
      avatar_url: null,
    }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    const rejected = await result.current.handleSendMessage("no chat open", [])
    expect(rejected).toBe(false)
    expect(mocks.chatApi.sendMessage).not.toHaveBeenCalled()

    mocks.paramsRef.current = { chatId: "chat-1" }
    rerender()
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    let resolveSend!: (message: Message) => void
    mocks.chatApi.sendMessage.mockImplementationOnce(
      () =>
        new Promise<Message>((resolve) => {
          resolveSend = resolve
        })
    )

    let sendPromise!: Promise<boolean | string>
    act(() => {
      sendPromise = result.current.handleSendMessage("hello without avatar", [])
    })

    await waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    const optimistic = result.current.messages.find((m) => m.text === "hello without avatar")
    expect(optimistic?.senderAvatar).toBe("")

    await act(async () => {
      resolveSend(makeMessage("server-no-avatar", { content: "hello without avatar" }))
      await sendPromise
    })
  })

  it("keeps confirmed optimistic ids while another send is pending and resets them when only non-send mutations are active", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1", { chat_type: "group", name: "Team" })],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    // Part A: concurrent sends A and B; A resolves while B is still pending; C starts while B is still pending.
    // Confirmed optimistic row A must stay hidden so it is not duplicated beside server-A.
    let resolveA!: (message: Message) => void
    let resolveB!: (message: Message) => void
    let resolveC!: (message: Message) => void
    mocks.chatApi.sendMessage
      .mockImplementationOnce(
        () =>
          new Promise<Message>((resolve) => {
            resolveA = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Message>((resolve) => {
            resolveB = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Message>((resolve) => {
            resolveC = resolve
          })
      )

    let promiseA!: Promise<boolean | string>
    let promiseB!: Promise<boolean | string>
    let promiseC!: Promise<boolean | string>
    act(() => {
      promiseA = result.current.handleSendMessage("concurrent-A", [])
      promiseB = result.current.handleSendMessage("concurrent-B", [])
    })
    await waitFor(() => {
      expect(resolveA).toBeTypeOf("function")
      expect(resolveB).toBeTypeOf("function")
    })

    await act(async () => {
      resolveA(
        makeMessage("server-A", {
          content: "concurrent-A",
          created_at: "2026-01-01T10:01:00Z",
        })
      )
    })
    await waitFor(() =>
      expect(result.current.messages.filter((m) => m.text === "concurrent-A")).toHaveLength(1)
    )

    act(() => {
      promiseC = result.current.handleSendMessage("concurrent-C", [])
    })
    await waitFor(() => expect(resolveC).toBeTypeOf("function"))
    expect(result.current.messages.filter((m) => m.text === "concurrent-A")).toHaveLength(1)

    await act(async () => {
      resolveB(
        makeMessage("server-B", {
          content: "concurrent-B",
          created_at: "2026-01-01T10:02:00Z",
        })
      )
      resolveC(
        makeMessage("server-C", {
          content: "concurrent-C",
          created_at: "2026-01-01T10:03:00Z",
        })
      )
      await Promise.all([promiseA, promiseB, promiseC])
    })

    // Part B: once no send mutation is in flight (even if an unrelated addParticipant mutation is pending),
    // confirmed optimistic ids are cleared so a subsequent send can render its optimistic row cleanly.
    vi.spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000001")
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000099")
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000002")
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000099")

    mocks.chatApi.sendMessage.mockResolvedValueOnce(
      makeMessage("server-first", {
        content: "settled-first",
        created_at: "2026-01-01T10:04:00Z",
      })
    )
    await act(async () => {
      await result.current.handleSendMessage("settled-first", [])
    })

    let resolveAddMember!: (value: { status: string }) => void
    mocks.chatApi.addParticipant.mockImplementationOnce(
      () =>
        new Promise<{ status: string }>((resolve) => {
          resolveAddMember = resolve
        })
    )
    act(() => {
      result.current.handleAddMember("peer-extra")
    })
    await waitFor(() => expect(resolveAddMember).toBeTypeOf("function"))

    let resolveSecondSend!: (message: Message) => void
    mocks.chatApi.sendMessage.mockImplementationOnce(
      () =>
        new Promise<Message>((resolve) => {
          resolveSecondSend = resolve
        })
    )
    let secondPromise!: Promise<boolean | string>
    act(() => {
      secondPromise = result.current.handleSendMessage("pending-second", [])
    })
    await waitFor(() => expect(resolveSecondSend).toBeTypeOf("function"))
    expect(result.current.messages.some((m) => m.text === "pending-second")).toBe(true)

    await act(async () => {
      resolveSecondSend(
        makeMessage("server-second", {
          content: "pending-second",
          created_at: "2026-01-01T10:05:00Z",
        })
      )
      resolveAddMember({ status: "ok" })
      await secondPromise
    })
  })

  it("does not clear a reply target belonging to another chat when a send resolves with the same message id", async () => {
    mocks.paramsRef.current = { chatId: "chat-2" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((chatId: string) =>
      Promise.resolve({
        items: [makeMessage("m-shared", { chat_id: chatId, content: `quote in ${chatId}` })],
        has_more: false,
        next_cursor: null,
      })
    )

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })
    await waitFor(() => expect(result.current.messages[0]?.id).toBe("m-shared"))
    const startReplyInChat2 = result.current.handleStartReply

    // Switch to chat-1, start a reply to m-shared, and launch a pending send in chat-1.
    mocks.paramsRef.current = { chatId: "chat-1" }
    rerender()
    await waitFor(() => expect(result.current.messages[0]?.text).toBe("quote in chat-1"))

    act(() => {
      result.current.handleStartReply("m-shared")
    })
    expect(result.current.replyingTo?.id).toBe("m-shared")

    let resolveChat1Send!: (message: Message) => void
    mocks.chatApi.sendMessage.mockImplementationOnce(
      () =>
        new Promise<Message>((resolve) => {
          resolveChat1Send = resolve
        })
    )
    let sendPromise!: Promise<boolean | string>
    act(() => {
      sendPromise = result.current.handleSendMessage("reply in chat-1", [])
    })
    await waitFor(() => expect(resolveChat1Send).toBeTypeOf("function"))

    // A reply target scoped to chat-2 with the same message id is recorded before chat-1's send resolves.
    act(() => {
      startReplyInChat2("m-shared")
    })

    await act(async () => {
      resolveChat1Send(
        makeMessage("server-reply-1", { chat_id: "chat-1", content: "reply in chat-1" })
      )
      await sendPromise
    })

    // Switching back to chat-2 must still show chat-2's reply target rather than having been cleared by chat-1's send.
    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    expect(result.current.replyingTo).toEqual({
      id: "m-shared",
      senderName: "User One",
      isMe: true,
      text: "quote in chat-2",
    })
  })

  it("ignores a stale handleCancelReply from a prior chat and cancels the active chat's reply after switching", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((chatId: string) =>
      Promise.resolve({
        items: [makeMessage(`m-${chatId}`, { chat_id: chatId, content: `hello ${chatId}` })],
        has_more: false,
        next_cursor: null,
      })
    )

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })
    await waitFor(() => expect(result.current.messages[0]?.id).toBe("m-chat-1"))

    const staleCancelChat1 = result.current.handleCancelReply

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    await waitFor(() => expect(result.current.messages[0]?.id).toBe("m-chat-2"))

    act(() => {
      result.current.handleStartReply("m-chat-2")
    })
    expect(result.current.replyingTo?.id).toBe("m-chat-2")

    act(() => {
      staleCancelChat1()
    })
    expect(result.current.replyingTo?.id).toBe("m-chat-2")

    act(() => {
      result.current.handleCancelReply()
    })
    expect(result.current.replyingTo).toBeNull()
  })
})

describe("useMessengerController — profile scoping, edit generations, reactions, and group presence", () => {
  it("preserves a profile opened during initial mount layout, clears it on account change, and updates getOtherParticipant", async () => {
    mocks.paramsRef.current = { chatId: "chat-shared" }
    const sharedPeer = {
      id: "peer-shared",
      email: "shared@example.com",
      full_name: "Shared Peer",
      avatar_url: null,
      is_active: true,
    }
    const user1 = {
      id: "user-1",
      email: "user1@example.com",
      full_name: "User One",
      avatar_url: null,
      is_active: true,
    }
    const user2 = {
      id: "user-2",
      email: "user2@example.com",
      full_name: "User Two",
      avatar_url: null,
      is_active: true,
    }
    const sharedChat = makeChat("chat-shared", {
      chat_type: "group",
      name: "Shared Group",
      participants: [sharedPeer, user1, user2],
    })
    const dmChat = makeChat("dm-pair", {
      chat_type: "dm",
      participants: [user1, user2],
    })

    mocks.chatApi.getChats.mockResolvedValue({
      items: [sharedChat, dmChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(sharedChat)

    const queryClient = createQueryClient()
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [sharedChat, dmChat],
      has_more: false,
      next_cursor: null,
    })

    const controllerBox: { current: ReturnType<typeof useMessengerController> | null } = {
      current: null,
    }

    function InitialProfileOpener({ onOpen }: { onOpen: () => void }) {
      const openedRef = useRef(false)
      useLayoutEffect(() => {
        if (!openedRef.current) {
          openedRef.current = true
          onOpen()
        }
      }, [onOpen])
      return null
    }

    function ProfileScopeHarness({ accountId }: { accountId: string }) {
      const controller = useMessengerController()
      useLayoutEffect(() => {
        controllerBox.current = controller
      }, [accountId, controller])
      return <InitialProfileOpener onOpen={controller.handleViewProfile} />
    }

    const { HookWrapper } = createHarness(queryClient)
    const { rerender } = render(
      <HookWrapper>
        <ProfileScopeHarness accountId="user-1" />
      </HookWrapper>
    )

    // Child layout effect opened profile before parent mount layout effect ran: unchanged scope keeps it open.
    expect(controllerBox.current?.profileUser?.id).toBe("peer-shared")
    expect(controllerBox.current?.getOtherParticipant(dmChat)?.id).toBe("user-2")

    // Switch account from user-1 to user-2: otherParticipant of sharedChat is still peer-shared,
    // so only user?.id in profileScopeKey changes — profileUser must reset and getOtherParticipant must refresh.
    mocks.authUserRef.current = {
      ...mocks.authUserRef.current!,
      id: "user-2",
      full_name: "User Two",
    }
    rerender(
      <HookWrapper>
        <ProfileScopeHarness accountId="user-2" />
      </HookWrapper>
    )

    expect(controllerBox.current?.profileUser).toBeNull()
    expect(controllerBox.current?.getOtherParticipant(dmChat)?.id).toBe("user-1")
  })

  // Nothing below the route boundary suspends today; this keeps the typed text if something ever does.
  it("gives the typed text back when an edit fails while the screen is on its loading fallback", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1", { content: "first" })],
      has_more: false,
      next_cursor: null,
    })
    let rejectEdit!: (error: Error) => void
    mocks.chatApi.editMessage.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectEdit = reject
        })
    )

    let suspendFor: Promise<void> | null = null
    const Gate = () => {
      if (suspendFor) use(suspendFor)
      return null
    }
    const { HookWrapper } = createHarness()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <HookWrapper>
        <Suspense fallback={null}>
          <Gate />
          {children}
        </Suspense>
      </HookWrapper>
    )
    const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    act(() => {
      result.current.handleEditMessage("m-1", "first")
    })
    act(() => {
      result.current.setEditingMessageContent("first updated")
    })
    act(() => {
      result.current.handleSaveEdit("m-1")
    })
    await waitFor(() => expect(rejectEdit).toBeTypeOf("function"))

    let resume!: () => void
    suspendFor = new Promise<void>((resolve) => (resume = resolve))
    await act(async () => rerender())
    await act(async () => {
      rejectEdit(new Error("edit failed while hidden"))
    })
    await flushQueryNotifications()
    await act(async () => {
      suspendFor = null
      rerender()
      resume()
    })

    expect(result.current.editingMessageId).toBe("m-1")
    expect(result.current.editingMessageContent).toBe("first updated")
  })

  it("does not give one account's edit text to another that arrived behind the loading fallback", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1", { content: "first" })],
      has_more: false,
      next_cursor: null,
    })
    let rejectEdit!: (error: Error) => void
    mocks.chatApi.editMessage.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectEdit = reject
        })
    )
    let suspendFor: Promise<void> | null = null
    const Gate = () => {
      if (suspendFor) use(suspendFor)
      return null
    }
    const { HookWrapper } = createHarness()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <HookWrapper>
        <Suspense fallback={null}>
          <Gate />
          {children}
        </Suspense>
      </HookWrapper>
    )
    const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    act(() => {
      result.current.handleEditMessage("m-1", "first")
    })
    act(() => {
      result.current.setEditingMessageContent("typed by the first account")
    })
    act(() => {
      result.current.handleSaveEdit("m-1")
    })
    await waitFor(() => expect(rejectEdit).toBeTypeOf("function"))

    let resume!: () => void
    suspendFor = new Promise<void>((resolve) => (resume = resolve))
    await act(async () => rerender())
    mocks.authUserRef.current = { ...mocks.authUserRef.current!, id: "user-2" }
    await act(async () => {
      rejectEdit(new Error("edit failed while hidden"))
    })
    await flushQueryNotifications()
    await act(async () => {
      suspendFor = null
      rerender()
      resume()
    })

    expect(result.current.editingMessageId).toBeNull()
    expect(result.current.editingMessageContent).toBe("")
  })

  it("shows an open editor only to the account and in the chat it was opened in", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeMessage("m-1", { content: "first" })],
      has_more: false,
      next_cursor: null,
    })
    const owner = mocks.authUserRef.current!
    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))
    act(() => {
      result.current.handleEditMessage("m-1", "first")
    })
    act(() => {
      result.current.setEditingMessageContent("not saved yet")
    })

    for (const [userId, chatId] of [
      ["user-2", "chat-1"],
      [owner.id, "chat-2"],
    ] as const) {
      mocks.authUserRef.current = { ...owner, id: userId }
      mocks.paramsRef.current = { chatId }
      rerender()
      expect(result.current.editingMessageId).toBeNull()
      expect(result.current.editingMessageContent).toBe("")
      act(() => {
        result.current.handleSaveEdit("m-1")
      })
      await flushQueryNotifications()
      expect(mocks.chatApi.editMessage).not.toHaveBeenCalled()
      // Saving nothing must not be what hides the text: open the editor again.
      mocks.authUserRef.current = owner
      mocks.paramsRef.current = { chatId: "chat-1" }
      rerender()
      act(() => {
        result.current.handleEditMessage("m-1", "not saved yet")
      })
    }
    expect(result.current.editingMessageContent).toBe("not saved yet")
  })

  it("ignores whitespace-only edits and prevents a stale failed edit from overwriting after a newer edit save", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeMessage("m-1", { content: "first" }),
        makeMessage("m-2", { content: "second", created_at: "2026-01-01T10:01:00Z" }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { queryClient, HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(2))

    // 1. Whitespace-only edit closes the editor without calling the API.
    act(() => {
      result.current.handleEditMessage("m-1", "first")
    })
    act(() => {
      result.current.setEditingMessageContent("   \t  ")
    })
    act(() => {
      result.current.handleSaveEdit("m-1")
    })
    await flushQueryNotifications()
    expect(result.current.editingMessageId).toBeNull()
    expect(mocks.chatApi.editMessage).not.toHaveBeenCalled()

    // 2. Monotonic edit generation: save m-1 (deferred failure), then edit & save m-2 (succeeds).
    // When m-1 subsequently fails, its stale draft must not reopen the editor.
    let rejectEdit1!: (error: Error) => void
    mocks.chatApi.editMessage
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectEdit1 = reject
          })
      )
      .mockResolvedValueOnce(makeMessage("m-2", { content: "second updated" }))

    act(() => {
      result.current.handleEditMessage("m-1", "first")
    })
    act(() => {
      result.current.setEditingMessageContent("first updated")
    })
    act(() => {
      result.current.handleSaveEdit("m-1")
    })
    await waitFor(() => expect(rejectEdit1).toBeTypeOf("function"))

    act(() => {
      result.current.handleEditMessage("m-2", "second")
    })
    act(() => {
      result.current.setEditingMessageContent("second updated")
    })
    act(() => {
      result.current.handleSaveEdit("m-2")
    })
    await waitFor(() => expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2))

    await act(async () => {
      rejectEdit1(new Error("stale edit failed"))
    })
    await waitFor(() => expect(queryClient.isMutating()).toBe(0))
    expect(result.current.editingMessageId).toBeNull()
    expect(result.current.editingMessageContent).toBe("")
  })

  it("matches exact message id, exact emoji, and latest selectedChatId when toggling reactions", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeChat("chat-1"), makeChat("chat-2")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockImplementation((chatId: string) =>
      Promise.resolve({
        items:
          chatId === "chat-1"
            ? [
                makeMessage("m-1", {
                  chat_id: "chat-1",
                  reactions: [
                    { emoji: "❤️", count: 1, reacted_by_me: true },
                    { emoji: "🔥", count: 1, reacted_by_me: false },
                  ],
                }),
                makeMessage("m-2", {
                  chat_id: "chat-1",
                  created_at: "2026-01-01T10:01:00Z",
                  reactions: [],
                }),
              ]
            : [makeMessage("m-3", { chat_id: "chat-2", reactions: [] })],
        has_more: false,
        next_cursor: null,
      })
    )

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })
    await waitFor(() => expect(result.current.messages).toHaveLength(2))

    // Toggle ❤️ on m-2 (unreacted, even though m-1 has ❤️ reacted) -> must call addReaction.
    act(() => {
      result.current.handleToggleReaction("m-2", "❤️")
    })
    await waitFor(() =>
      expect(mocks.chatApi.addReaction).toHaveBeenCalledWith("chat-1", "m-2", "❤️")
    )
    expect(mocks.chatApi.removeReaction).not.toHaveBeenCalled()

    // Toggle 🔥 on m-1 (unreacted, even though m-1 has ❤️ reacted) -> must call addReaction.
    act(() => {
      result.current.handleToggleReaction("m-1", "🔥")
    })
    await waitFor(() =>
      expect(mocks.chatApi.addReaction).toHaveBeenCalledWith("chat-1", "m-1", "🔥")
    )
    expect(mocks.chatApi.removeReaction).not.toHaveBeenCalled()

    // Switch to chat-2 -> handleToggleReaction must target chat-2, not stale chat-1.
    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    await waitFor(() => expect(result.current.messages[0]?.id).toBe("m-3"))

    act(() => {
      result.current.handleToggleReaction("m-3", "👍")
    })
    await waitFor(() =>
      expect(mocks.chatApi.addReaction).toHaveBeenCalledWith("chat-2", "m-3", "👍")
    )
  })

  it("reports group chats and DMs without presence records as offline", async () => {
    const groupChat = makeChat("group-1", {
      chat_type: "group",
      name: "Physics Group",
    })
    const onlineDmChat = makeChat("dm-1", {
      chat_type: "dm",
    })
    const offlineDmChat = makeChat("dm-2", {
      chat_type: "dm",
    })
    mocks.presenceMapRef.current = {
      "peer-group-1": { active: true, last_seen_at: null },
      "peer-dm-1": { active: true, last_seen_at: null },
    }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat, onlineDmChat, offlineDmChat],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.contacts).toHaveLength(3))
    expect(result.current.contacts.find((c) => c.id === "group-1")?.online).toBe(false)
    expect(result.current.contacts.find((c) => c.id === "dm-1")?.online).toBe(true)
    expect(result.current.contacts.find((c) => c.id === "dm-2")?.online).toBe(false)
  })
})
