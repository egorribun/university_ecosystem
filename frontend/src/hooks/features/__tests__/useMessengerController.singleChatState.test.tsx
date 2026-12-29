import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query"
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, Message, MessagesListResponse } from "@/api/chat"
import type { ChatParticipant } from "@/api/generated"
import { useMessengerController } from "../useMessengerController"

interface HoistedMocks {
  chatId: string | undefined
  chatApi: {
    getChats: ReturnType<typeof vi.fn>
    getChat: ReturnType<typeof vi.fn>
    getMessages: ReturnType<typeof vi.fn>
    markRead: ReturnType<typeof vi.fn>
  }
  navigate: ReturnType<typeof vi.fn>
  messenger: {
    presenceMap: Record<string, never>
    isConnected: boolean
    sendJoin: ReturnType<typeof vi.fn>
    sendLeave: ReturnType<typeof vi.fn>
  }
  user: { id: string; full_name: string; role: string }
}

const mocks = vi.hoisted((): HoistedMocks => ({
  chatId: "chat-1",
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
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
  user: { id: "current-user", full_name: "Current User", role: "student" },
}))

vi.mock("@/api/chat", () => ({ chatApi: mocks.chatApi }))
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ chatId: mocks.chatId }),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: mocks.user }) }))
vi.mock("@/contexts/MessengerContext", () => ({ useMessenger: () => mocks.messenger }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/api/client", () => ({ default: { get: vi.fn() } }))

const currentUserParticipant: ChatParticipant = {
  id: "current-user",
  full_name: "Current User",
  avatar_url: null,
  email: "",
  is_active: true,
}

const peerParticipant: ChatParticipant = {
  id: "owner",
  full_name: "Owner",
  avatar_url: null,
  email: "",
  is_active: true,
}

const directChat: Chat = {
  id: "chat-1",
  chat_type: "dm",
  participants: [currentUserParticipant, peerParticipant],
  unread_count: 0,
  created_at: "2026-11-09T10:00:00Z",
  updated_at: "2026-11-09T10:00:00Z",
}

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
  const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() }
  const response: AxiosResponse = {
    data: null,
    status,
    statusText: "",
    headers: {},
    config,
  }
  return new AxiosError("request failed", "ERR_BAD_REQUEST", config, undefined, response)
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let queryClient: QueryClient | undefined

function createClient(): QueryClient {
  queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  })
  return queryClient
}

function renderController(client: QueryClient = createClient()) {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return {
    client,
    ...renderHook(() => useMessengerController(), { wrapper: Wrapper }),
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.chatId = "chat-1"
  mocks.chatApi.getChats.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  mocks.chatApi.getMessages.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  mocks.chatApi.markRead.mockResolvedValue({ success: true })
})

afterEach(() => {
  onlineManager.setOnline(true)
  queryClient?.clear()
  queryClient = undefined
})

describe("useMessengerController single-chat loading state", () => {
  it("tracks loading, error, retry loading, and recovery for a direct chat", async () => {
    const firstAttempt = createDeferred<Chat>()
    const secondAttempt = createDeferred<Chat>()
    mocks.chatApi.getChat
      .mockReturnValueOnce(firstAttempt.promise)
      .mockReturnValueOnce(secondAttempt.promise)
    mocks.chatApi.markRead.mockRejectedValueOnce(httpError(500))

    const { result, unmount } = renderController()

    await waitFor(() => expect(mocks.chatApi.getChat).toHaveBeenCalledTimes(1))
    expect(result.current.singleChatStatus).toBe("loading")
    expect(result.current.activeChat).toBeNull()

    act(() => {
      firstAttempt.reject(httpError(500))
    })

    await waitFor(() => expect(result.current.singleChatStatus).toBe("error"))
    expect(mocks.chatApi.getChat).toHaveBeenCalledTimes(1)
    expect(result.current.activeChat).toBeNull()

    act(() => {
      void result.current.refetchSingleChat()
    })

    await waitFor(() => expect(mocks.chatApi.getChat).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.singleChatStatus).toBe("loading"))

    act(() => {
      secondAttempt.resolve(directChat)
    })

    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
    expect(result.current.singleChatStatus).toBeNull()
    unmount()
  })

  it.each([403, 404])(
    "marks the direct chat unavailable and clears restored messages on HTTP %i",
    async (status) => {
      const client = createClient()
      const restoredAt = Date.now() - 60 * 60_000
      client.setQueryData(["messages", "chat-1"], cachedPage, { updatedAt: restoredAt })
      mocks.chatApi.getChat.mockRejectedValue(httpError(status))
      mocks.chatApi.getMessages.mockRejectedValue(httpError(status))
      mocks.chatApi.markRead.mockRejectedValue(httpError(status))

      const { result, unmount } = renderController(client)

      await waitFor(() => expect(result.current.singleChatStatus).toBe("unavailable"))
      expect(mocks.chatApi.getChat).toHaveBeenCalledTimes(1)
      expect(client.getQueryData(["messages", "chat-1"])).toEqual({
        items: [],
        has_more: false,
        next_cursor: null,
      })
      expect(result.current.activeChat).toBeNull()
      unmount()
    }
  )

  it("reports no single-chat status when no chat is selected", async () => {
    mocks.chatId = undefined
    const { result, unmount } = renderController()

    await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1))
    expect(result.current.selectedChatId).toBeNull()
    expect(result.current.singleChatStatus).toBeNull()
    expect(mocks.chatApi.getChat).not.toHaveBeenCalled()
    unmount()
  })

  it("reports no single-chat status when the chat is already in the loaded list", async () => {
    mocks.chatApi.getChat.mockResolvedValue(directChat)
    mocks.chatApi.getChats.mockResolvedValue({
      items: [directChat],
      has_more: false,
      next_cursor: null,
    })
    const { result, unmount } = renderController()

    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
    expect(result.current.singleChatStatus).toBeNull()
    unmount()
  })

  it("reports loading when the direct chat query is paused offline", async () => {
    onlineManager.setOnline(false)
    try {
      const { result, unmount } = renderController()

      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      expect(result.current.singleChatStatus).toBe("loading")
      expect(result.current.activeChat).toBeNull()
      expect(mocks.chatApi.getChat).not.toHaveBeenCalled()
      unmount()
    } finally {
      onlineManager.setOnline(true)
    }
  })

  it.each([403, 404])(
    "hides a stale listed group chat and marks it unavailable on HTTP %i denial",
    async (status) => {
      const staleGroup: Chat = {
        ...directChat,
        chat_type: "group",
        name: "Stale group",
      }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [staleGroup],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getChat.mockRejectedValue(httpError(status))
      mocks.chatApi.getMessages.mockRejectedValue(httpError(status))
      mocks.chatApi.markRead.mockRejectedValue(httpError(status))

      const { client, result, unmount } = renderController()

      await waitFor(() => expect(client.getQueryData(["chats", "chat-1"])).toBeNull())
      expect(result.current.activeChat).toBeNull()
      expect(result.current.singleChatStatus).toBe("unavailable")
      unmount()
    }
  )
})

describe("useMessengerController active group metadata", () => {
  it("prefers fresh group metadata from chat detail while preserving list unread count", async () => {
    const previousUser = mocks.user
    mocks.user = { id: "me", full_name: "Me", role: "student" }
    const me: ChatParticipant = {
      id: "me",
      full_name: "Me",
      avatar_url: null,
      email: "",
      is_active: true,
    }
    const oldOwner: ChatParticipant = {
      id: "old-owner",
      full_name: "Old Owner",
      avatar_url: null,
      email: "",
      is_active: true,
    }
    const bob: ChatParticipant = {
      id: "bob",
      full_name: "Bob",
      avatar_url: null,
      email: "",
      is_active: true,
    }
    const staleGroup: Chat = {
      id: "chat-1",
      chat_type: "group",
      name: "Old",
      created_by: "old-owner",
      participants: [me, oldOwner, bob],
      unread_count: 2,
      created_at: "2026-11-09T10:00:00Z",
      updated_at: "2026-11-09T10:00:00Z",
    }
    const freshReceipts = [{ user_id: "bob", last_read_at: "2026-11-09T10:05:00Z" }]
    const freshGroup: Chat = {
      id: "chat-1",
      chat_type: "group",
      name: "New",
      created_by: "me",
      participants: [me, bob],
      unread_count: 0,
      read_receipts: freshReceipts,
      created_at: "2026-11-09T10:00:00Z",
      updated_at: "2026-11-09T10:05:00Z",
    }
    const client = createClient()
    client.setQueryData(["chats"], {
      items: [staleGroup],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChats.mockResolvedValue({
      items: [staleGroup],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(freshGroup)

    try {
      const { result, unmount } = renderController(client)

      await waitFor(() => {
        expect(mocks.chatApi.getChat).toHaveBeenCalled()
        expect(result.current.activeChat?.read_receipts).toEqual(freshReceipts)
      })

      expect(result.current.activeChat?.name).toBe("New")
      expect(result.current.activeChat?.created_by).toBe("me")
      expect(result.current.activeChat?.participants).toHaveLength(2)
      expect(
        result.current.activeChat?.participants.some(
          (participant) => participant.id === "old-owner"
        )
      ).toBe(false)
      expect(result.current.activeChat?.unread_count).toBe(2)
      unmount()
    } finally {
      mocks.user = previousUser
    }
  })

  it.each<{ label: string; liveLastMessage: Message | undefined }>([
    {
      label: "newer message",
      liveLastMessage: {
        id: "msg-2",
        chat_id: "chat-1",
        sender_id: "bob",
        content: "Latest message",
        created_at: "2026-11-09T10:06:00Z",
        read_status: false,
        attachments: [],
      },
    },
    {
      label: "edited message",
      liveLastMessage: {
        id: "msg-1",
        chat_id: "chat-1",
        sender_id: "bob",
        content: "Edited message",
        created_at: "2026-11-09T10:01:00Z",
        edited_at: "2026-11-09T10:07:00Z",
        read_status: true,
        attachments: [],
      },
    },
    { label: "deleted message", liveLastMessage: undefined },
  ])(
    "preserves live list $label and presence over stale detail metadata",
    async ({ liveLastMessage }) => {
      const previousUser = mocks.user
      mocks.user = { id: "me", full_name: "Me", role: "student" }
      const me: ChatParticipant = {
        id: "me",
        full_name: "Me",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const oldOwner: ChatParticipant = {
        id: "old-owner",
        full_name: "Old Owner",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const bob: ChatParticipant = {
        id: "bob",
        full_name: "Bob",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const staleMessage: Message = {
        id: "msg-1",
        chat_id: "chat-1",
        sender_id: "bob",
        content: "Original message",
        created_at: "2026-11-09T10:01:00Z",
        read_status: true,
        attachments: [],
      }
      const livePresence = {
        bob: { active: true, last_seen_at: "2026-11-09T10:06:00Z" },
      }
      const stalePresence = {
        bob: { active: false, last_seen_at: "2026-11-09T10:01:00Z" },
      }
      const freshReceipts = [{ user_id: "bob", last_read_at: "2026-11-09T10:05:00Z" }]
      const listGroup: Chat = {
        id: "chat-1",
        chat_type: "group",
        name: "Old",
        created_by: "old-owner",
        participants: [me, oldOwner, bob],
        unread_count: 2,
        last_message: liveLastMessage,
        presence: livePresence,
        created_at: "2026-11-09T10:00:00Z",
        updated_at: "2026-11-09T10:00:00Z",
      }
      const detailGroup: Chat = {
        id: "chat-1",
        chat_type: "group",
        name: "New",
        created_by: "me",
        participants: [me, bob],
        unread_count: 0,
        last_message: staleMessage,
        presence: stalePresence,
        read_receipts: freshReceipts,
        created_at: "2026-11-09T10:00:00Z",
        updated_at: "2026-11-09T10:05:00Z",
      }
      const now = Date.now()
      const client = createClient()
      client.setQueryData(
        ["chats"],
        { items: [listGroup], has_more: false, next_cursor: null },
        { updatedAt: now - 10_000 }
      )
      client.setQueryData(["chats", "chat-1"], detailGroup, {
        updatedAt: now - 5_000,
      })
      mocks.chatApi.getChat.mockResolvedValue(detailGroup)
      onlineManager.setOnline(false)

      try {
        const { result, unmount } = renderController(client)

        await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
        if (liveLastMessage === undefined) {
          expect(result.current.activeChat?.last_message).toBeUndefined()
        } else {
          expect(result.current.activeChat?.last_message).toEqual(liveLastMessage)
        }
        expect(result.current.activeChat?.presence).toEqual(livePresence)
        expect(result.current.activeChat?.name).toBe("New")
        expect(result.current.activeChat?.created_by).toBe("me")
        expect(result.current.activeChat?.participants).toEqual([me, bob])
        expect(result.current.activeChat?.unread_count).toBe(2)
        expect(result.current.activeChat?.read_receipts).toEqual(freshReceipts)
        unmount()
      } finally {
        client.clear()
        onlineManager.setOnline(true)
        mocks.user = previousUser
      }
    }
  )

  it.each([
    { label: "equal", listUpdatedAt: "2026-11-09T10:05:00Z" },
    { label: "newer", listUpdatedAt: "2026-11-09T10:08:00Z" },
  ])(
    "keeps list group metadata when chats cache is newer with $label updated_at",
    async ({ listUpdatedAt }) => {
      const previousUser = mocks.user
      mocks.user = { id: "me", full_name: "Me", role: "student" }
      const me: ChatParticipant = {
        id: "me",
        full_name: "Me",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const oldOwner: ChatParticipant = {
        id: "old-owner",
        full_name: "Old Owner",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const bob: ChatParticipant = {
        id: "bob",
        full_name: "Bob",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const olderDetail: Chat = {
        id: "chat-1",
        chat_type: "group",
        name: "Older",
        created_by: "old-owner",
        participants: [me, oldOwner, bob],
        unread_count: 0,
        read_receipts: [{ user_id: "bob", last_read_at: "2026-11-09T10:04:00Z" }],
        created_at: "2026-11-09T10:00:00Z",
        updated_at: "2026-11-09T10:05:00Z",
      }
      const fresherList: Chat = {
        id: "chat-1",
        chat_type: "group",
        name: "Fresh",
        created_by: "me",
        participants: [me, bob],
        unread_count: 3,
        read_receipts: [{ user_id: "bob", last_read_at: "2026-11-09T10:06:00Z" }],
        created_at: "2026-11-09T10:00:00Z",
        updated_at: listUpdatedAt,
      }
      const now = Date.now()
      const client = createClient()
      client.setQueryData(["chats", "chat-1"], olderDetail, {
        updatedAt: now - 10_000,
      })
      client.setQueryData(
        ["chats"],
        { items: [fresherList], has_more: false, next_cursor: null },
        { updatedAt: now - 5_000 }
      )
      mocks.chatApi.getChat.mockResolvedValue(olderDetail)
      onlineManager.setOnline(false)

      try {
        const { result, unmount } = renderController(client)

        await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
        expect(result.current.activeChat?.name).toBe("Fresh")
        expect(result.current.activeChat?.created_by).toBe("me")
        expect(result.current.activeChat?.participants).toEqual([me, bob])
        expect(result.current.activeChat?.unread_count).toBe(3)
        expect(result.current.activeChat?.read_receipts).toEqual([
          { user_id: "bob", last_read_at: "2026-11-09T10:06:00Z" },
        ])
        unmount()
      } finally {
        client.clear()
        onlineManager.setOnline(true)
        mocks.user = previousUser
      }
    }
  )

  it.each<{
    label: string
    detailUpdatedAt: string
    listUpdatedAt: string
    detailCacheOffsetMs?: number
    listCacheOffsetMs?: number
    detailCacheAt?: number
    listCacheAt?: number
  }>([
    {
      label: "detail updated_at is older even when detail cache is newer",
      detailUpdatedAt: "2026-11-09T10:05:00Z",
      listUpdatedAt: "2026-11-09T10:08:00Z",
      detailCacheOffsetMs: -5_000,
      listCacheOffsetMs: -10_000,
    },
    {
      label: "updated_at and cache timestamps tie at the same millisecond",
      detailUpdatedAt: "2026-11-09T10:05:00Z",
      listUpdatedAt: "2026-11-09T10:05:00Z",
      detailCacheOffsetMs: -5_000,
      listCacheOffsetMs: -5_000,
    },
    {
      label: "both cache timestamps are zero",
      detailUpdatedAt: "2026-11-09T10:05:00Z",
      listUpdatedAt: "2026-11-09T10:05:00Z",
      detailCacheAt: 0,
      listCacheAt: 0,
    },
    {
      label: "list updated_at is empty while chats cache is newer",
      detailUpdatedAt: "2026-11-09T10:05:00Z",
      listUpdatedAt: "",
      detailCacheOffsetMs: -10_000,
      listCacheOffsetMs: -5_000,
    },
  ])(
    "keeps list group metadata when $label",
    async ({
      detailUpdatedAt,
      listUpdatedAt,
      detailCacheOffsetMs = 0,
      listCacheOffsetMs = 0,
      detailCacheAt,
      listCacheAt,
    }) => {
      const previousUser = mocks.user
      mocks.user = { id: "me", full_name: "Me", role: "student" }
      const me: ChatParticipant = {
        id: "me",
        full_name: "Me",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const oldOwner: ChatParticipant = {
        id: "old-owner",
        full_name: "Old Owner",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const bob: ChatParticipant = {
        id: "bob",
        full_name: "Bob",
        avatar_url: null,
        email: "",
        is_active: true,
      }
      const staleDetail: Chat = {
        id: "chat-1",
        chat_type: "group",
        name: "Older",
        created_by: "old-owner",
        participants: [me, oldOwner, bob],
        unread_count: 0,
        read_receipts: [{ user_id: "bob", last_read_at: "2026-11-09T10:04:00Z" }],
        created_at: "2026-11-09T10:00:00Z",
        updated_at: detailUpdatedAt,
      }
      const currentList: Chat = {
        id: "chat-1",
        chat_type: "group",
        name: "Fresh",
        created_by: "me",
        participants: [me, bob],
        unread_count: 3,
        read_receipts: [{ user_id: "bob", last_read_at: "2026-11-09T10:06:00Z" }],
        created_at: "2026-11-09T10:00:00Z",
        updated_at: listUpdatedAt,
      }
      const now = Date.now()
      const client = createClient()
      client.setQueryData(["chats", "chat-1"], staleDetail, {
        updatedAt: detailCacheAt ?? now + detailCacheOffsetMs,
      })
      client.setQueryData(
        ["chats"],
        { items: [currentList], has_more: false, next_cursor: null },
        { updatedAt: listCacheAt ?? now + listCacheOffsetMs }
      )
      mocks.chatApi.getChat.mockResolvedValue(staleDetail)
      onlineManager.setOnline(false)

      try {
        const { result, unmount } = renderController(client)

        await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
        expect(result.current.activeChat?.name).toBe("Fresh")
        expect(result.current.activeChat?.created_by).toBe("me")
        expect(result.current.activeChat?.participants).toEqual([me, bob])
        expect(result.current.activeChat?.unread_count).toBe(3)
        expect(result.current.activeChat?.read_receipts).toEqual([
          { user_id: "bob", last_read_at: "2026-11-09T10:06:00Z" },
        ])
        unmount()
      } finally {
        client.clear()
        onlineManager.setOnline(true)
        mocks.user = previousUser
      }
    }
  )
})
