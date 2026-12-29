// Behavioral tests for group read receipt status derivation in useMessengerController.
import { cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  await Promise.resolve()
})

describe("useMessengerController — group read receipt status", () => {
  it("reports sent status and zero viewers when a group has no read receipts", async () => {
    const groupChat = makeGroupChat()
    const queryClient = createQueryClient()
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(groupChat)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeControllerMessage("msg-1", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:00:00Z",
          read_status: false,
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages).toHaveLength(1)
      expect(mocks.chatApi.getChat).toHaveBeenCalledWith("group-1", expect.any(AbortSignal))
      expect(queryClient.getQueryState(["chats", "group-1"])?.fetchStatus).toBe("idle")
    })

    expect(result.current.messages[0]).toMatchObject({
      status: "sent",
      seenByCount: 0,
      seenByTotal: 2,
    })
  })

  it("reports read status when another member receipt is at or after the message time", async () => {
    const groupChat = makeGroupChat()
    const queryClient = createQueryClient()
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue({
      ...groupChat,
      read_receipts: [{ user_id: "peer-a", last_read_at: "2026-01-01T10:00:00Z" }],
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeControllerMessage("msg-1", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:00:00Z",
          read_status: false,
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages).toHaveLength(1)
      expect(result.current.activeChat?.read_receipts).toHaveLength(1)
    })

    expect(result.current.messages[0]).toMatchObject({
      status: "read",
      seenByCount: 1,
      seenByTotal: 2,
    })
  })

  it("keeps sent status when only the sender has a read receipt on an own group message", async () => {
    const groupChat = makeGroupChat()
    const queryClient = createQueryClient()
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue({
      ...groupChat,
      read_receipts: [{ user_id: "user-1", last_read_at: "2026-01-01T10:05:00Z" }],
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeControllerMessage("msg-1", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:00:00Z",
          read_status: false,
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages).toHaveLength(1)
      expect(result.current.activeChat?.read_receipts).toHaveLength(1)
    })

    expect(result.current.messages[0]).toMatchObject({
      status: "sent",
      seenByCount: 0,
      seenByTotal: 2,
    })
  })

  it("keeps sent status when another member receipt is earlier than the message time", async () => {
    const groupChat = makeGroupChat()
    const queryClient = createQueryClient()
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue({
      ...groupChat,
      read_receipts: [{ user_id: "peer-a", last_read_at: "2026-01-01T09:59:59Z" }],
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeControllerMessage("msg-1", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:00:00Z",
          read_status: false,
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages).toHaveLength(1)
      expect(result.current.activeChat?.read_receipts).toHaveLength(1)
    })

    expect(result.current.messages[0]).toMatchObject({
      status: "sent",
      seenByCount: 0,
      seenByTotal: 2,
    })
  })

  it("keeps sent status when a group message is microseconds newer than another member receipt in the same millisecond", async () => {
    const groupChat = makeGroupChat()
    const queryClient = createQueryClient()
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue({
      ...groupChat,
      read_receipts: [{ user_id: "peer-a", last_read_at: "2026-12-01T12:00:00.123400Z" }],
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeControllerMessage("msg-exact", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-12-01T12:00:00.123400Z",
          read_status: false,
        }),
        makeControllerMessage("msg-later", {
          chat_id: "group-1",
          sender_id: "user-1",
          created_at: "2026-12-01T12:00:00.123600Z",
          read_status: false,
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.messages).toHaveLength(2)
      expect(result.current.activeChat?.read_receipts).toHaveLength(1)
    })

    expect(result.current.messages.find((message) => message.id === "msg-exact")).toMatchObject({
      status: "read",
      seenByCount: 1,
      seenByTotal: 2,
    })
    expect(result.current.messages.find((message) => message.id === "msg-later")).toMatchObject({
      status: "sent",
      seenByCount: 0,
      seenByTotal: 2,
    })
  })

  it("keeps direct chat status driven by read_status without group seen counts", async () => {
    const directChat = makeControllerChat("chat-1", { chat_type: "dm" })
    const queryClient = createQueryClient()
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [directChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(directChat)
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        makeControllerMessage("msg-unread", {
          chat_id: "chat-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:00:00Z",
          read_status: false,
        }),
        makeControllerMessage("msg-read", {
          chat_id: "chat-1",
          sender_id: "user-1",
          created_at: "2026-01-01T10:01:00Z",
          read_status: true,
        }),
      ],
      has_more: false,
      next_cursor: null,
    })

    const { HookWrapper } = createControllerHarness(queryClient)
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => {
      expect(result.current.activeChat?.id).toBe("chat-1")
      expect(result.current.messages).toHaveLength(2)
    })

    const unread = result.current.messages.find((message) => message.id === "msg-unread")
    const read = result.current.messages.find((message) => message.id === "msg-read")
    expect(unread?.status).toBe("sent")
    expect(unread?.seenByCount).toBeUndefined()
    expect(read?.status).toBe("read")
    expect(read?.seenByCount).toBeUndefined()
  })
})
