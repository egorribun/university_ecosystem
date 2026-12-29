// Behavioral tests for leaving a group chat and removing participants in useMessengerController.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MessagesListResponse } from "@/api/chat"
import {
  clearReplayCheckpoints,
  peekReplayCheckpoint,
  writeReplayCheckpoint,
} from "@/hooks/chatReplayCheckpoints"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import {
  createControllerHarness,
  makeControllerChat,
  makeControllerMessage,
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

const GROUP_PARTICIPANTS = [
  {
    id: "user-1",
    email: "user1@example.com",
    full_name: "User One",
    avatar_url: null,
    is_active: true,
  },
  {
    id: "peer-a",
    email: "peera@example.com",
    full_name: "Peer A",
    avatar_url: null,
    is_active: true,
  },
  {
    id: "peer-b",
    email: "peerb@example.com",
    full_name: "Peer B",
    avatar_url: null,
    is_active: true,
  },
]

const makeGroupChat = () =>
  makeControllerChat("group-1", {
    chat_type: "group",
    name: "Study Group",
    participants: GROUP_PARTICIPANTS,
  })

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000 },
      mutations: { retry: false },
    },
  })

beforeEach(async () => {
  vi.clearAllMocks()
  window.localStorage.clear()
  window.sessionStorage.clear()
  clearReplayCheckpoints("user-1")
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
  mocks.chatApi.getChats.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockResolvedValue(makeControllerChat("chat-1"))
  mocks.chatApi.getCurrentChat.mockResolvedValue(makeGroupChat())
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
  mocks.chatApi.removeParticipant.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  clearReplayCheckpoints("user-1")
  window.sessionStorage.clear()
  await Promise.resolve()
})

describe("useMessengerController — leaving a group and removing members", () => {
  it("removes cached chat, messages, and replay checkpoint and exits when leaving the open group", async () => {
    const groupChat = makeGroupChat()
    const msg = makeControllerMessage("msg-1", { chat_id: "group-1" })
    const initialMessages: MessagesListResponse = {
      items: [msg],
      has_more: false,
      next_cursor: null,
    }
    const queryClient = createQueryClient()
    queryClient.setQueryData(["chats", "group-1"], groupChat)
    queryClient.setQueryData<MessagesListResponse>(["messages", "group-1"], initialMessages)
    writeReplayCheckpoint("user-1", "group-1", 5, "resume-cursor-1", "group-1")

    let leftGroup = false
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockImplementation(async () => ({
      items: leftGroup ? [] : [groupChat],
      has_more: false,
      next_cursor: null,
    }))
    mocks.chatApi.getChat.mockResolvedValue(groupChat)
    mocks.chatApi.getMessages.mockResolvedValue(initialMessages)
    mocks.chatApi.removeParticipant.mockImplementation(async () => {
      leftGroup = true
      return { status: "ok" }
    })

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("group-1")
      expect(result.current.chatsFetching).toBe(false)
      expect(queryClient.getQueryState(["chats", "group-1"])?.fetchStatus).toBe("idle")
      expect(queryClient.getQueryState(["messages", "group-1"])?.fetchStatus).toBe("idle")
    })

    act(() => {
      result.current.setShowGroupInfo(true)
    })
    expect(result.current.showGroupInfo).toBe(true)

    act(() => {
      result.current.handleRemoveMember("user-1")
    })
    expect(result.current.confirmDialog).not.toBeNull()

    act(() => {
      result.current.confirmDialog?.onConfirm()
    })

    await waitFor(() => {
      expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "user-1")
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", ignoreBlocker: true })
      expect(result.current.showGroupInfo).toBe(false)
    })

    expect(queryClient.getQueryData(["chats", "group-1"])).toBeUndefined()
    expect(queryClient.getQueryState(["chats", "group-1"])).toBeUndefined()
    expect(queryClient.getQueryData(["messages", "group-1"])).toBeUndefined()
    expect(queryClient.getQueryState(["messages", "group-1"])).toBeUndefined()
    expect(peekReplayCheckpoint("user-1", "group-1")).toBeUndefined()
    expect(result.current.showGroupInfo).toBe(false)
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", ignoreBlocker: true })
  })

  it("removes departed group state without navigating when the reader switches chats before completion", async () => {
    const groupChat = makeGroupChat()
    const chat2 = makeControllerChat("chat-2")
    const msg = makeControllerMessage("msg-1", { chat_id: "group-1" })
    const groupMessages: MessagesListResponse = {
      items: [msg],
      has_more: false,
      next_cursor: null,
    }
    const queryClient = createQueryClient()
    queryClient.setQueryData(["chats", "group-1"], groupChat)
    queryClient.setQueryData<MessagesListResponse>(["messages", "group-1"], groupMessages)
    writeReplayCheckpoint("user-1", "group-1", 5, "resume-cursor-2", "group-1")

    let leftGroup = false
    let resolveRemove!: (value: { status: string }) => void
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockImplementation(async () => ({
      items: leftGroup ? [chat2] : [groupChat, chat2],
      has_more: false,
      next_cursor: null,
    }))
    mocks.chatApi.getChat.mockResolvedValue(groupChat)
    mocks.chatApi.getMessages.mockImplementation(async (chatId: string) => ({
      items: chatId === "group-1" ? [msg] : [],
      has_more: false,
      next_cursor: null,
    }))
    mocks.chatApi.removeParticipant.mockImplementationOnce(
      () =>
        new Promise<{ status: string }>((resolve) => {
          resolveRemove = resolve
        })
    )

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("group-1")
      expect(result.current.chatsFetching).toBe(false)
      expect(queryClient.getQueryState(["chats", "group-1"])?.fetchStatus).toBe("idle")
      expect(queryClient.getQueryState(["messages", "group-1"])?.fetchStatus).toBe("idle")
    })

    act(() => {
      result.current.handleRemoveMember("user-1")
    })
    expect(result.current.confirmDialog).not.toBeNull()

    act(() => {
      result.current.confirmDialog?.onConfirm()
    })
    await waitFor(() => {
      expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "user-1")
      expect(resolveRemove).toBeTypeOf("function")
    })

    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-2")
      expect(result.current.chatsFetching).toBe(false)
    })

    mocks.chatApi.getChats.mockClear()
    leftGroup = true
    await act(async () => {
      resolveRemove({ status: "ok" })
    })

    await waitFor(() => {
      expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1)
    })

    expect(queryClient.getQueryData(["chats", "group-1"])).toBeUndefined()
    expect(queryClient.getQueryState(["chats", "group-1"])).toBeUndefined()
    expect(queryClient.getQueryData(["messages", "group-1"])).toBeUndefined()
    expect(queryClient.getQueryState(["messages", "group-1"])).toBeUndefined()
    expect(peekReplayCheckpoint("user-1", "group-1")).toBeUndefined()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("does not navigate when a leave-group response arrives after unmount", async () => {
    const groupChat = makeGroupChat()
    const msg = makeControllerMessage("msg-1", { chat_id: "group-1" })
    const groupMessages: MessagesListResponse = {
      items: [msg],
      has_more: false,
      next_cursor: null,
    }
    const queryClient = createQueryClient()
    queryClient.setQueryData(["chats", "group-1"], groupChat)
    queryClient.setQueryData<MessagesListResponse>(["messages", "group-1"], groupMessages)
    writeReplayCheckpoint("user-1", "group-1", 5, "resume-cursor-unmount", "group-1")

    let leftGroup = false
    let resolveRemove!: (value: { status: string }) => void
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockImplementation(async () => ({
      items: leftGroup ? [] : [groupChat],
      has_more: false,
      next_cursor: null,
    }))
    mocks.chatApi.getChat.mockResolvedValue(groupChat)
    mocks.chatApi.getMessages.mockResolvedValue(groupMessages)
    mocks.chatApi.removeParticipant.mockImplementationOnce(
      () =>
        new Promise<{ status: string }>((resolve) => {
          resolveRemove = resolve
        })
    )

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result, unmount } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("group-1")
      expect(result.current.chatsFetching).toBe(false)
      expect(queryClient.getQueryState(["chats", "group-1"])?.fetchStatus).toBe("idle")
      expect(queryClient.getQueryState(["messages", "group-1"])?.fetchStatus).toBe("idle")
    })

    act(() => {
      result.current.handleRemoveMember("user-1")
    })
    expect(result.current.confirmDialog).not.toBeNull()

    act(() => {
      result.current.confirmDialog?.onConfirm()
    })
    await waitFor(() => {
      expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "user-1")
      expect(resolveRemove).toBeTypeOf("function")
    })

    unmount()

    await act(async () => {
      leftGroup = true
      resolveRemove({ status: "ok" })
    })

    await waitFor(() => {
      expect(queryClient.getQueryData(["chats", "group-1"])).toBeUndefined()
    })

    expect(queryClient.getQueryState(["chats", "group-1"])).toBeUndefined()
    expect(queryClient.getQueryData(["messages", "group-1"])).toBeUndefined()
    expect(queryClient.getQueryState(["messages", "group-1"])).toBeUndefined()
    expect(peekReplayCheckpoint("user-1", "group-1")).toBeUndefined()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("keeps cached group state and replay checkpoint when removing another participant", async () => {
    const groupChat = makeGroupChat()
    const msg = makeControllerMessage("msg-1", { chat_id: "group-1" })
    const groupMessages: MessagesListResponse = {
      items: [msg],
      has_more: false,
      next_cursor: null,
    }
    const queryClient = createQueryClient()
    queryClient.setQueryData(["chats", "group-1"], groupChat)
    queryClient.setQueryData<MessagesListResponse>(["messages", "group-1"], groupMessages)
    writeReplayCheckpoint("user-1", "group-1", 5, "resume-cursor-3", "group-1")

    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(groupChat)
    mocks.chatApi.getMessages.mockResolvedValue(groupMessages)

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("group-1")
      expect(result.current.chatsFetching).toBe(false)
      expect(queryClient.getQueryState(["chats", "group-1"])?.fetchStatus).toBe("idle")
      expect(queryClient.getQueryState(["messages", "group-1"])?.fetchStatus).toBe("idle")
    })

    mocks.chatApi.getChats.mockClear()
    mocks.chatApi.getChat.mockClear()

    act(() => {
      result.current.handleRemoveMember("peer-a")
    })
    expect(result.current.confirmDialog).not.toBeNull()

    act(() => {
      result.current.confirmDialog?.onConfirm()
    })

    await waitFor(() => {
      expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "peer-a")
      expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1)
      expect(mocks.chatApi.getChat).toHaveBeenCalledWith("group-1", expect.any(AbortSignal))
    })

    expect(queryClient.getQueryData(["chats", "group-1"])).toEqual(groupChat)
    expect(queryClient.getQueryState(["chats", "group-1"])).toBeDefined()
    expect(queryClient.getQueryData(["messages", "group-1"])).toEqual(groupMessages)
    expect(queryClient.getQueryState(["messages", "group-1"])).toBeDefined()
    expect(peekReplayCheckpoint("user-1", "group-1")).toEqual({
      sequence: 5,
      resumeToken: "resume-cursor-3",
    })
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})
