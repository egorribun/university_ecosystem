// Behavioral tests for useMessengerController message version merging across refetches and history paging.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, Message as ApiMessage, MessagesListResponse } from "@/api/chat"
import type { User } from "@/types/User"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import {
  createControllerHarness,
  makeControllerChat,
  makeControllerMessage,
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
  paramsRef: { current: { chatId: "chat-1" } as { chatId?: string } },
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

const messageKey = ["messages", "chat-1"] as const

type PageRequest = "hydration" | "older history"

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
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })

const makeMessage = (id: string, overrides: Partial<ApiMessage> = {}): ApiMessage =>
  makeControllerMessage(id, {
    created_at: "2026-08-25T10:00:00Z",
    ...overrides,
  })

const withNullSender = (msg: ApiMessage): ApiMessage => {
  const copy: ApiMessage = { ...msg }
  Object.assign(copy, { sender: null })
  return copy
}

const makePage = (
  items: ApiMessage[],
  hasMore = true,
  nextCursor: string | null = "cursor-older"
): MessagesListResponse => ({
  items,
  has_more: hasMore,
  next_cursor: nextCursor,
})

const cachedSender: User = {
  id: "peer-1",
  email: "peer1@example.com",
  full_name: "Cached Peer",
  avatar_url: "/cached-peer.png",
  is_active: true,
}

const serverSender: User = {
  id: "peer-1",
  email: "peer1@example.com",
  full_name: "Server Peer",
  avatar_url: "/server-peer.png",
  is_active: true,
}

const activeClients = new Set<QueryClient>()

const withMergedPage = async (
  requestKind: PageRequest,
  current: MessagesListResponse,
  fetched: MessagesListResponse,
  check: (state: ReturnType<typeof useMessengerController>, cache: MessagesListResponse) => void,
  whilePending?: (queryClient: QueryClient) => void
) => {
  const pendingPage = createDeferred<MessagesListResponse>()
  mocks.chatApi.getMessages.mockReturnValue(pendingPage.promise)
  const queryClient = createQueryClient()
  activeClients.add(queryClient)
  queryClient.setQueryData(messageKey, current)
  const { HookWrapper } = createControllerHarness(queryClient, { withEnglishI18n: true })
  const { result, unmount } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
  let request: Promise<unknown> | undefined
  try {
    await waitFor(
      () => {
        expect(result.current.messages.map(({ id }) => id)).toEqual(
          current.items.map(({ id }) => id)
        )
      },
      { timeout: 1000 }
    )
    act(() => {
      request =
        requestKind === "hydration"
          ? result.current.refetchMessages()
          : result.current.handleLoadOlderMessages()
    })
    await waitFor(
      () => {
        if (requestKind === "hydration") {
          expect(queryClient.getQueryState(messageKey)?.fetchStatus).toBe("fetching")
        } else {
          expect(result.current.isLoadingOlderMessages).toBe(true)
        }
        expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(1)
      },
      { timeout: 1000 }
    )
    act(() => {
      whilePending?.(queryClient)
    })
    await act(async () => {
      pendingPage.resolve(fetched)
      await request
    })
    await waitFor(
      () => {
        const cache = queryClient.getQueryData<MessagesListResponse>(messageKey)
        expect(cache).toBeDefined()
        if (cache) check(result.current, cache)
      },
      { timeout: 1000 }
    )
  } finally {
    try {
      unmount()
    } finally {
      pendingPage.resolve(fetched)
      try {
        await request
      } finally {
        try {
          await queryClient.cancelQueries()
        } finally {
          queryClient.clear()
          activeClients.delete(queryClient)
        }
      }
    }
  }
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
    items: [makeControllerChat("chat-1")],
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
  for (const client of activeClients) {
    await client.cancelQueries()
    client.clear()
  }
  activeClients.clear()
  restoreCurrentBrowserSession()
  await Promise.resolve()
})

describe.each<PageRequest>(["hydration", "older history"])(
  "useMessengerController message version merge during %s",
  (kind) => {
    it("adopts server read receipt when the cached message is unread", async () => {
      const live = makeMessage("msg-1", { read_status: false, read_at: null })
      const fetched = makeMessage("msg-1", {
        read_status: true,
        read_at: "2026-08-25T12:05:00Z",
      })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.read_status).toBe(true)
          expect(cache.items[0]?.read_at).toBe("2026-08-25T12:05:00Z")
          expect(state.messages[0]).toMatchObject({
            id: "msg-1",
            status: "read",
            readAt: "2026-08-25T12:05:00Z",
          })
        }
      )
    })

    it.each([
      {
        name: "when the server snapshot is still unread",
        fetchedReadStatus: false,
        fetchedReadAt: null,
      },
      {
        name: "when the server snapshot carries an older read timestamp",
        fetchedReadStatus: true,
        fetchedReadAt: "2026-08-25T12:01:00Z",
      },
    ])("never regresses cached read state $name", async ({ fetchedReadStatus, fetchedReadAt }) => {
      const live = makeMessage("msg-1", {
        read_status: true,
        read_at: "2026-08-25T12:05:00Z",
      })
      const fetched = makeMessage("msg-1", {
        read_status: fetchedReadStatus,
        read_at: fetchedReadAt,
      })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.read_status).toBe(true)
          expect(cache.items[0]?.read_at).toBe("2026-08-25T12:05:00Z")
          expect(state.messages[0]).toMatchObject({
            id: "msg-1",
            status: "read",
            readAt: "2026-08-25T12:05:00Z",
          })
        }
      )
    })

    it.each([
      {
        name: "keeps the newer server read timestamp when both sides are read",
        liveReadAt: "2026-08-25T12:05:00Z",
        fetchedReadAt: "2026-08-25T12:10:00Z",
        expectedReadAt: "2026-08-25T12:10:00Z",
      },
      {
        name: "replaces an invalid cached read timestamp with a valid server read timestamp",
        liveReadAt: "invalid-date",
        fetchedReadAt: "2026-08-25T12:10:00Z",
        expectedReadAt: "2026-08-25T12:10:00Z",
      },
      {
        name: "preserves a valid cached read timestamp when the server read timestamp is invalid",
        liveReadAt: "2026-08-25T12:05:00Z",
        fetchedReadAt: "invalid-date",
        expectedReadAt: "2026-08-25T12:05:00Z",
      },
      {
        name: "preserves the cached read timestamp when both read timestamps are invalid",
        liveReadAt: "invalid-live-date",
        fetchedReadAt: "invalid-server-date",
        expectedReadAt: "invalid-live-date",
      },
    ])("$name", async ({ liveReadAt, fetchedReadAt, expectedReadAt }) => {
      const live = makeMessage("msg-1", { read_status: true, read_at: liveReadAt })
      const fetched = makeMessage("msg-1", { read_status: true, read_at: fetchedReadAt })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.read_status).toBe(true)
          expect(cache.items[0]?.read_at).toBe(expectedReadAt)
          expect(state.messages[0]).toMatchObject({
            id: "msg-1",
            status: "read",
            readAt: expectedReadAt,
          })
        }
      )
    })

    it("replaces cached reply preview text with an empty tombstone when server reply is deleted", async () => {
      const live = makeMessage("msg-1", {
        reply_to: {
          id: "orig-1",
          sender_id: "peer-1",
          sender_name: "Peer One",
          content: "original text",
          deleted_at: null,
        },
      })
      const deletedReply = {
        id: "orig-1",
        sender_id: "peer-1",
        sender_name: "Peer One",
        content: "",
        deleted_at: "2026-08-25T12:04:00Z",
      }
      const fetched = makeMessage("msg-1", { reply_to: deletedReply })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.reply_to).toEqual(deletedReply)
          expect(state.messages[0]?.replyTo).toEqual({
            id: "orig-1",
            senderName: "Peer One",
            isMe: false,
            text: "",
            deletedAt: "2026-08-25T12:04:00Z",
          })
        }
      )
    })

    it("keeps a live-deleted reply preview even when the server snapshot lacks deleted_at", async () => {
      const originalReply = {
        id: "orig-1",
        sender_id: "peer-1",
        sender_name: "Peer One",
        content: "original text",
        deleted_at: null,
      }
      const deletedReply = {
        id: "orig-1",
        sender_id: "peer-1",
        sender_name: "Peer One",
        content: "",
        deleted_at: "2026-08-25T12:06:00Z",
      }
      const live = makeMessage("msg-1", { reply_to: originalReply })
      const fetched = makeMessage("msg-1", { reply_to: originalReply })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.reply_to).toEqual(deletedReply)
          expect(state.messages[0]?.replyTo).toEqual({
            id: "orig-1",
            senderName: "Peer One",
            isMe: false,
            text: "",
            deletedAt: "2026-08-25T12:06:00Z",
          })
        },
        (queryClient) => {
          queryClient.setQueryData(messageKey, makePage([{ ...live, reply_to: deletedReply }]))
        }
      )
    })

    it("clears cached reply preview when the server reports reply_to as null", async () => {
      const live = makeMessage("msg-1", {
        reply_to: {
          id: "orig-1",
          sender_id: "peer-1",
          sender_name: "Peer One",
          content: "original text",
          deleted_at: null,
        },
      })
      const fetched = makeMessage("msg-1", { reply_to: null })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.reply_to).toBeNull()
          expect(state.messages[0]?.replyTo).toBeNull()
        }
      )
    })

    it("adopts server reply preview when cached reply_to is null", async () => {
      const serverReply = {
        id: "orig-1",
        sender_id: "peer-1",
        sender_name: "Peer One",
        content: "server reply text",
        deleted_at: null,
      }
      const live = makeMessage("msg-1", { reply_to: null })
      const fetched = makeMessage("msg-1", { reply_to: serverReply })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.reply_to).toEqual(serverReply)
          expect(state.messages[0]?.replyTo).toEqual({
            id: "orig-1",
            senderName: "Peer One",
            isMe: false,
            text: "server reply text",
            deletedAt: null,
          })
        }
      )
    })

    it("fills missing sender from server when cached sender is undefined", async () => {
      const live = makeMessage("msg-1", { sender_id: "peer-1", sender: undefined })
      const fetched = makeMessage("msg-1", { sender_id: "peer-1", sender: serverSender })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.sender).toEqual(serverSender)
          expect(state.messages[0]?.senderName).toBe("Server Peer")
          expect(state.messages[0]?.senderAvatar).toBe("/server-peer.png")
        }
      )
    })

    it("fills missing sender from server when cached sender is null at runtime", async () => {
      const live = withNullSender(makeMessage("msg-1", { sender_id: "peer-1" }))
      const fetched = makeMessage("msg-1", { sender_id: "peer-1", sender: serverSender })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.sender).toEqual(serverSender)
          expect(state.messages[0]?.senderName).toBe("Server Peer")
          expect(state.messages[0]?.senderAvatar).toBe("/server-peer.png")
        }
      )
    })

    it("preserves non-null cached sender details over server sender", async () => {
      const live = makeMessage("msg-1", { sender_id: "peer-1", sender: cachedSender })
      const fetched = makeMessage("msg-1", { sender_id: "peer-1", sender: serverSender })

      await withMergedPage(
        kind,
        makePage([live]),
        makePage([fetched], false, null),
        (state, cache) => {
          expect(cache.items[0]?.sender).toEqual(cachedSender)
          expect(state.messages[0]?.senderName).toBe("Cached Peer")
          expect(state.messages[0]?.senderAvatar).toBe("/cached-peer.png")
        }
      )
    })
  }
)

describe("useMessengerController reply preview refresh during hydration", () => {
  it("replaces cached reply preview content with edited server reply when unchanged during fetch", async () => {
    const live = makeMessage("msg-1", {
      reply_to: {
        id: "orig-1",
        sender_id: "peer-1",
        sender_name: "Peer One",
        content: "before edit",
        deleted_at: null,
      },
    })
    const serverReply = {
      id: "orig-1",
      sender_id: "peer-1",
      sender_name: "Peer One",
      content: "after server edit",
      deleted_at: null,
    }
    const fetched = makeMessage("msg-1", { reply_to: serverReply })

    await withMergedPage(
      "hydration",
      makePage([live]),
      makePage([fetched], false, null),
      (state, cache) => {
        expect(cache.items[0]?.reply_to).toEqual(serverReply)
        expect(state.messages[0]?.replyTo).toEqual({
          id: "orig-1",
          senderName: "Peer One",
          isMe: false,
          text: "after server edit",
          deletedAt: null,
        })
      }
    )
  })

  it("preserves live reply preview when replaced with a new object during fetch", async () => {
    const initialReply = {
      id: "orig-1",
      sender_id: "peer-1",
      sender_name: "Peer One",
      content: "initial quote",
      deleted_at: null,
    }
    const liveReply = {
      id: "orig-1",
      sender_id: "peer-1",
      sender_name: "Peer One",
      content: "live edited quote",
      deleted_at: null,
    }
    const serverReply = {
      id: "orig-1",
      sender_id: "peer-1",
      sender_name: "Peer One",
      content: "server snapshot quote",
      deleted_at: null,
    }
    const live = makeMessage("msg-1", { reply_to: initialReply })
    const fetched = makeMessage("msg-1", { reply_to: serverReply })

    await withMergedPage(
      "hydration",
      makePage([live]),
      makePage([fetched], false, null),
      (state, cache) => {
        expect(cache.items[0]?.reply_to).toEqual(liveReply)
        expect(state.messages[0]?.replyTo).toEqual({
          id: "orig-1",
          senderName: "Peer One",
          isMe: false,
          text: "live edited quote",
          deletedAt: null,
        })
      },
      (queryClient) => {
        queryClient.setQueryData(messageKey, makePage([{ ...live, reply_to: liveReply }]))
      }
    )
  })
})

const withMissingUpdatedAt = (chat: Chat): Chat => {
  const copy: Chat = { ...chat }
  Object.assign(copy, { updated_at: undefined })
  return copy
}

const withMergedGroupChat = async (
  inList: Chat,
  detail: Chat,
  check: (state: ReturnType<typeof useMessengerController>) => void
) => {
  mocks.chatApi.getChats.mockResolvedValue({
    items: [inList],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockResolvedValue(detail)
  const queryClient = createQueryClient()
  activeClients.add(queryClient)
  const { HookWrapper } = createControllerHarness(queryClient, { withEnglishI18n: true })
  const { result, unmount } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
  try {
    await waitFor(
      () => {
        expect(result.current.activeChat?.unread_count).toBe(inList.unread_count)
        expect(result.current.activeChat?.read_receipts).toEqual(detail.read_receipts)
      },
      { timeout: 1000 }
    )
    check(result.current)
  } finally {
    try {
      unmount()
    } finally {
      try {
        await queryClient.cancelQueries()
      } finally {
        queryClient.clear()
        activeClients.delete(queryClient)
      }
    }
  }
}

describe("useMessengerController group chat metadata merge", () => {
  const detailReceipts = [{ user_id: "peer-chat-1", last_read_at: "2026-06-01T09:59:00Z" }]

  it("prefers detail metadata when detail updated_at is newer within the same millisecond", async () => {
    const inList = makeControllerChat("chat-1", {
      chat_type: "group",
      name: "List Group",
      unread_count: 3,
      updated_at: "2026-06-01T10:00:00.123111Z",
      read_receipts: [],
    })
    const detail = makeControllerChat("chat-1", {
      chat_type: "group",
      name: "Detail Group",
      unread_count: 9,
      updated_at: "2026-06-01T10:00:00.123456Z",
      read_receipts: detailReceipts,
    })

    await withMergedGroupChat(inList, detail, (state) => {
      expect(state.activeChat?.name).toBe("Detail Group")
      expect(state.activeChat?.updated_at).toBe("2026-06-01T10:00:00.123456Z")
      expect(state.activeChat?.unread_count).toBe(3)
      expect(state.activeChat?.read_receipts).toEqual(detailReceipts)
    })
  })

  it("keeps list metadata when the list entry is missing updated_at", async () => {
    const inList = withMissingUpdatedAt(
      makeControllerChat("chat-1", {
        chat_type: "group",
        name: "List Group",
        unread_count: 3,
        read_receipts: [],
      })
    )
    const detail = makeControllerChat("chat-1", {
      chat_type: "group",
      name: "Detail Group",
      unread_count: 9,
      updated_at: "2026-06-01T10:00:00.123456Z",
      read_receipts: detailReceipts,
    })

    await withMergedGroupChat(inList, detail, (state) => {
      expect(state.activeChat?.name).toBe("List Group")
      expect(state.activeChat?.updated_at).toBeUndefined()
      expect(state.activeChat?.unread_count).toBe(3)
      expect(state.activeChat?.read_receipts).toEqual(detailReceipts)
    })
  })

  it("keeps list metadata when the detail response is missing updated_at", async () => {
    const inList = makeControllerChat("chat-1", {
      chat_type: "group",
      name: "List Group",
      unread_count: 3,
      updated_at: "2026-06-01T10:00:00.123111Z",
      read_receipts: [],
    })
    const detail = withMissingUpdatedAt(
      makeControllerChat("chat-1", {
        chat_type: "group",
        name: "Detail Group",
        unread_count: 9,
        read_receipts: detailReceipts,
      })
    )

    await withMergedGroupChat(inList, detail, (state) => {
      expect(state.activeChat?.name).toBe("List Group")
      expect(state.activeChat?.updated_at).toBe("2026-06-01T10:00:00.123111Z")
      expect(state.activeChat?.unread_count).toBe(3)
      expect(state.activeChat?.read_receipts).toEqual(detailReceipts)
    })
  })
})
