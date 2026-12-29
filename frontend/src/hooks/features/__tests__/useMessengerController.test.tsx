import { renderHook, waitFor, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import type { Message, MessagesListResponse } from "@/api/chat"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"

/**
 * UseMessengerController unit tests.
 *
 * Covers regression guards + baseline hook API:
 *  Blob URL memory leak (createObjectURL tracking + revokeObjectURL
 *    on success / error / unmount).
 *  - getOtherParticipant correctly excludes current user.
 *  - chat selection from URL params.
 *  - contacts derivation from chats + presenceMap.
 *  - confirmDialog state machine for clearChat + deleteChat.
 *  defaultValue antipattern removal (mock t passes keys
 *    through verbatim; assertions check key name without fallback string).
 *
 * Mocking strategy uses vi.hoisted() to share mock fns between the
 * top-level vi.mock factories (which are hoisted to file top) and the
 * test setup blocks (which run after imports are evaluated).
 */

// ---------- Hoisted mocks (vi.hoisted) ----------

const mocks = vi.hoisted(() => ({
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getMessages: vi.fn(),
    sendMessage: vi.fn(),
    markRead: vi.fn(),
    createChat: vi.fn(),
    clearChat: vi.fn(),
    deleteChat: vi.fn(),
    // Author-only edit / soft-delete
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    // Emoji reactions
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
  },
  navigate: vi.fn(),
  paramsRef: { current: {} as { chatId?: string } },
  testUser: {
    id: "current-user-id",
    email: "test@example.com",
    full_name: "Test User",
    avatar_url: "/avatar.png",
    is_active: true,
    role: "student",
  },
  apiClient: {
    get: vi.fn(),
  },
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
  useAuth: () => ({ user: mocks.testUser }),
}))

vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    presenceMap: {},
    isConnected: true,
    sendTyping: vi.fn(),
    // The controller's room-lifecycle effect calls sendJoin/
    // sendLeave on chat-select; the mock must provide them or the effect throws.
    sendJoin: vi.fn(),
    sendLeave: vi.fn(),
    getTypingUsersForChat: () => [],
    unreadCount: 0,
  }),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    // The transform reads i18n.language for the absolute
    // date-divider label (formatDate locale). Provide a stable language so the
    // memo doesn't throw on `i18n.language`.
    i18n: { language: "en" },
  }),
}))

vi.mock("@/api/client", () => ({
  default: mocks.apiClient,
}))

// ---------- Helpers ----------

let activeQueryClient: QueryClient

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={activeQueryClient}>{children}</QueryClientProvider>
)

let useMessengerController: typeof import("../useMessengerController").useMessengerController

// ---------- Setup ----------

beforeEach(async () => {
  ;({ useMessengerController } = await import("../useMessengerController"))
  activeQueryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  vi.clearAllMocks()
  mocks.paramsRef.current = {}
  mocks.testUser.role = "student"

  // URL spies — restored each test (vi.clearAllMocks would wipe their
  // return values otherwise).
  mocks.createObjectURL.mockClear().mockReturnValue("blob:mock-url")
  mocks.revokeObjectURL.mockClear()
  Object.defineProperty(URL, "createObjectURL", {
    value: mocks.createObjectURL,
    writable: true,
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    value: mocks.revokeObjectURL,
    writable: true,
  })

  // Default chatApi behaviour — empty list, no chats. Tests override.
  mocks.chatApi.getChats.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  // Real GET /chats/{id} returns a Chat object; null is reserved by
  // chatQueryOptions for HTTP 403/404 denials.
  mocks.chatApi.getChat.mockImplementation(async (chatId: string) => ({
    id: chatId,
    participants: [{ id: "current-user-id" }, { id: "peer-a" }],
    unread_count: 0,
  }))
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.sendMessage.mockResolvedValue({
    id: "server-msg-id",
    chat_id: "chat-1",
    sender_id: "current-user-id",
    content: "hello",
    created_at: new Date().toISOString(),
    read_status: false,
    attachments: [],
  })
  mocks.chatApi.markRead.mockResolvedValue({ success: true })
  mocks.chatApi.editMessage.mockResolvedValue({ status: "ok" })
  mocks.chatApi.deleteMessage.mockResolvedValue({ status: "ok" })
  mocks.chatApi.addReaction.mockResolvedValue({ status: "ok" })
  mocks.chatApi.removeReaction.mockResolvedValue({ status: "ok" })
  mocks.apiClient.get.mockResolvedValue({ data: mocks.testUser })
})

afterEach(() => {
  activeQueryClient.clear()
  vi.restoreAllMocks()
})

// ---------- Tests ----------

describe("useMessengerController", () => {
  describe("chat management capability", () => {
    it("exposes destructive chat actions only for an admin", () => {
      const initialRole = mocks.testUser.role
      const { result: participant } = renderHook(() => useMessengerController(), { wrapper })
      expect(participant.current.canManageChat).toBe(false)

      mocks.testUser.role = "admin"
      const { result: admin } = renderHook(() => useMessengerController(), { wrapper })
      expect(admin.current.canManageChat).toBe(true)
      mocks.testUser.role = initialRole
    })

    it("recomputes the capability after a role transition without remounting", () => {
      mocks.testUser.role = "student"
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })

      expect(result.current.canManageChat).toBe(false)

      mocks.testUser.role = "admin"
      rerender()
      expect(result.current.canManageChat).toBe(true)

      mocks.testUser.role = "teacher"
      rerender()
      expect(result.current.canManageChat).toBe(false)
    })
  })

  describe("cursor history hydration", () => {
    beforeEach(() => {
      mocks.chatApi.getChat.mockResolvedValue({
        id: "chat-1",
        participants: [{ id: "current-user-id" }, { id: "peer" }],
        unread_count: 0,
      })
    })

    const makeApiMessage = (id: string, createdAt: string, content = id) => ({
      id,
      chat_id: "chat-1",
      sender_id: "peer",
      content,
      created_at: createdAt,
      read_status: false,
      attachments: [],
    })

    it("prepends an older page, deduplicates ids, and keeps chronological order", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const current = makeApiMessage("m-current", "2026-08-25T12:00:00Z")
      const older = makeApiMessage("m-older", "2026-08-25T11:00:00Z")
      const olderTie = makeApiMessage("m-before-older", "2026-08-25T11:00:00Z")
      mocks.chatApi.getMessages.mockImplementation((_chatId: string, cursor?: string) =>
        cursor
          ? Promise.resolve({
              items: [older, current, olderTie],
              has_more: false,
              next_cursor: null,
            })
          : Promise.resolve({
              items: [current],
              has_more: true,
              next_cursor: "cursor-older",
            })
      )

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.map((message) => message.id)).toEqual(["m-current"])
      )

      await act(async () => {
        await result.current.handleLoadOlderMessages()
      })

      await waitFor(() =>
        expect(result.current.messages.map((message) => message.id)).toEqual([
          "m-before-older",
          "m-older",
          "m-current",
        ])
      )
      expect(result.current.hasMoreMessages).toBe(false)
      expect(mocks.chatApi.getMessages).toHaveBeenCalledWith(
        "chat-1",
        "cursor-older",
        50,
        expect.any(AbortSignal)
      )
    })

    it("coalesces concurrent requests for the same older cursor page", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const current = makeApiMessage("m-current", "2026-08-25T12:00:00Z")
      let resolveOlder:
        ((value: { items: never[]; has_more: false; next_cursor: null }) => void) | undefined
      const olderRequest = new Promise<{ items: never[]; has_more: false; next_cursor: null }>(
        (resolve) => {
          resolveOlder = resolve
        }
      )
      mocks.chatApi.getMessages.mockImplementation((_chatId: string, cursor?: string) =>
        cursor
          ? olderRequest
          : Promise.resolve({
              items: [current],
              has_more: true,
              next_cursor: "cursor-older",
            })
      )

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.hasMoreMessages).toBe(true))

      let first: Promise<void> | undefined
      let second: Promise<void> | undefined
      act(() => {
        first = result.current.handleLoadOlderMessages()
        second = result.current.handleLoadOlderMessages()
      })
      expect(
        mocks.chatApi.getMessages.mock.calls.filter((call) => call[1] === "cursor-older")
      ).toHaveLength(1)

      resolveOlder?.({ items: [], has_more: false, next_cursor: null })
      await act(async () => {
        await Promise.all([first, second])
      })
    })

    it("does not request older history without a selected chat or a complete cursor", async () => {
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })

      await act(() => result.current.handleLoadOlderMessages())
      expect(mocks.chatApi.getMessages).not.toHaveBeenCalled()

      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getMessages.mockResolvedValueOnce({
        items: [],
        has_more: true,
        next_cursor: null,
      })
      rerender()
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await act(() => result.current.handleLoadOlderMessages())

      expect(mocks.chatApi.getMessages).toHaveBeenCalledOnce()
      expect(result.current.isLoadingOlderMessages).toBe(false)
    })

    it("surfaces a non-aborted older-history failure and allows retry", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getMessages.mockImplementation((_chatId: string, cursor?: string) =>
        cursor
          ? Promise.reject(new Error("history unavailable"))
          : Promise.resolve({ items: [], has_more: true, next_cursor: "cursor-older" })
      )
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.hasMoreMessages).toBe(true))

      await act(() => result.current.handleLoadOlderMessages())

      expect(result.current.olderMessagesError).toBe(true)
      expect(result.current.isLoadingOlderMessages).toBe(false)
    })

    it("aborts an older-history failure on unmount without surfacing an error", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      let rejectOlder!: (reason?: unknown) => void
      const olderRequest = new Promise<never>((_resolve, reject) => {
        rejectOlder = reject
      })
      mocks.chatApi.getMessages.mockImplementation((_chatId: string, cursor?: string) =>
        cursor
          ? olderRequest
          : Promise.resolve({ items: [], has_more: true, next_cursor: "cursor-older" })
      )
      const { result, unmount } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.hasMoreMessages).toBe(true))

      let request!: Promise<void>
      act(() => {
        request = result.current.handleLoadOlderMessages()
      })
      const signal = mocks.chatApi.getMessages.mock.calls.find(
        (call) => call[1] === "cursor-older"
      )?.[3] as AbortSignal
      unmount()
      expect(signal.aborted).toBe(true)

      rejectOlder(new Error("cancelled"))
      await request
    })

    it("drops an older page that resolves after navigation to another chat", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      let resolveOlder!: (value: {
        items: ReturnType<typeof makeApiMessage>[]
        has_more: false
        next_cursor: null
      }) => void
      const olderRequest = new Promise<{
        items: ReturnType<typeof makeApiMessage>[]
        has_more: false
        next_cursor: null
      }>((resolve) => {
        resolveOlder = resolve
      })
      mocks.chatApi.getMessages.mockImplementation((_chatId: string, cursor?: string) =>
        cursor
          ? olderRequest
          : Promise.resolve({ items: [], has_more: true, next_cursor: "cursor-older" })
      )
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.hasMoreMessages).toBe(true))

      let request!: Promise<void>
      act(() => {
        request = result.current.handleLoadOlderMessages()
      })
      const signal = mocks.chatApi.getMessages.mock.calls.find(
        (call) => call[1] === "cursor-older"
      )?.[3] as AbortSignal
      mocks.paramsRef.current = { chatId: "chat-2" }
      rerender()
      await waitFor(() => expect(signal.aborted).toBe(true))

      resolveOlder({
        items: [makeApiMessage("stale-older", "2026-08-25T10:00:00Z")],
        has_more: false,
        next_cursor: null,
      })
      await request

      expect(result.current.messages.some((message) => message.id === "stale-older")).toBe(false)
      expect(result.current.olderMessagesError).toBe(false)
    })

    it("preserves a WebSocket-only message when REST hydration resolves later", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const restMessage = makeApiMessage("m-rest", "2026-08-25T11:00:00Z")
      const liveMessage = makeApiMessage("m-live", "2026-08-25T12:00:00Z")
      let resolveHydration:
        | ((value: {
            items: ReturnType<typeof makeApiMessage>[]
            has_more: false
            next_cursor: null
          }) => void)
        | undefined
      mocks.chatApi.getMessages.mockReturnValue(
        new Promise((resolve) => {
          resolveHydration = resolve
        })
      )
      const queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const localWrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      )
      const { result } = renderHook(() => useMessengerController(), { wrapper: localWrapper })

      act(() => {
        queryClient.setQueryData(["messages", "chat-1"], {
          items: [liveMessage],
          has_more: false,
          next_cursor: null,
        })
      })
      resolveHydration?.({ items: [restMessage], has_more: false, next_cursor: null })

      await waitFor(() =>
        expect(result.current.messages.map((message) => message.id)).toEqual(["m-rest", "m-live"])
      )
    })

    it.each([
      {
        name: "edit",
        stale: { content: "stale REST content", edited_at: null },
        live: { content: "new live content", edited_at: "2026-08-25T12:01:00Z" },
        expected: {
          text: "new live content",
          editedAt: "2026-08-25T12:01:00Z",
          deletedAt: null,
        },
      },
      {
        name: "delete",
        stale: { content: "stale REST content", deleted_at: null },
        live: {
          content: "",
          attachments: [],
          deleted_at: "2026-08-25T12:02:00Z",
        },
        expected: {
          text: "",
          editedAt: null,
          deletedAt: "2026-08-25T12:02:00Z",
        },
      },
    ])(
      "keeps a live same-id $name when stale REST hydration resolves later",
      async ({ stale, live, expected }) => {
        mocks.paramsRef.current = { chatId: "chat-1" }
        mocks.chatApi.getChats.mockResolvedValue({
          items: [
            {
              id: "chat-1",
              participants: [{ id: "current-user-id" }, { id: "peer" }],
              unread_count: 0,
            },
          ],
          has_more: false,
          next_cursor: null,
        })
        const staleMessage = {
          ...makeApiMessage("m-shared", "2026-08-25T12:00:00Z"),
          ...stale,
        }
        const liveMessage = {
          ...makeApiMessage("m-shared", "2026-08-25T12:00:00Z"),
          ...live,
        }
        let resolveHydration:
          | ((value: {
              items: ReturnType<typeof makeApiMessage>[]
              has_more: false
              next_cursor: null
            }) => void)
          | undefined
        mocks.chatApi.getMessages.mockReturnValue(
          new Promise((resolve) => {
            resolveHydration = resolve
          })
        )
        const queryClient = new QueryClient({
          defaultOptions: {
            queries: { retry: false, gcTime: 0 },
            mutations: { retry: false },
          },
        })
        const localWrapper = ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        )
        const { result } = renderHook(() => useMessengerController(), { wrapper: localWrapper })

        act(() => {
          queryClient.setQueryData(["messages", "chat-1"], {
            items: [liveMessage],
            has_more: false,
            next_cursor: null,
          })
        })
        resolveHydration?.({ items: [staleMessage], has_more: false, next_cursor: null })

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1)
          expect(result.current.messages[0]).toMatchObject(expected)
        })
      }
    )

    it.each([
      {
        name: "edit",
        initial: {
          content: "cached older edit",
          edited_at: "2026-08-25T11:00:00Z",
        },
        server: {
          content: "authoritative newer edit",
          edited_at: "2026-08-25T12:00:00Z",
        },
        expected: {
          text: "authoritative newer edit",
          editedAt: "2026-08-25T12:00:00Z",
          deletedAt: null,
        },
      },
      {
        name: "delete",
        initial: {
          content: "cached live text",
          deleted_at: null,
        },
        server: {
          content: "",
          attachments: [],
          deleted_at: "2026-08-25T12:02:00Z",
        },
        expected: {
          text: "",
          deletedAt: "2026-08-25T12:02:00Z",
        },
      },
    ])(
      "accepts an authoritative REST $name after reconnect when cache missed the frame",
      async ({ initial, server, expected }) => {
        mocks.paramsRef.current = { chatId: "chat-1" }
        mocks.chatApi.getChats.mockResolvedValue({
          items: [
            {
              id: "chat-1",
              participants: [{ id: "current-user-id" }, { id: "peer" }],
              unread_count: 0,
            },
          ],
          has_more: false,
          next_cursor: null,
        })
        mocks.chatApi.getMessages.mockResolvedValueOnce({
          items: [
            {
              ...makeApiMessage("m-shared", "2026-08-25T10:00:00Z"),
              ...initial,
            },
          ],
          has_more: false,
          next_cursor: null,
        })
        const queryClient = new QueryClient({
          defaultOptions: {
            queries: { retry: false, gcTime: 0 },
            mutations: { retry: false },
          },
        })
        const localWrapper = ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        )
        const { result } = renderHook(() => useMessengerController(), { wrapper: localWrapper })
        await waitFor(() => expect(result.current.messages).toHaveLength(1))

        mocks.chatApi.getMessages.mockResolvedValue({
          items: [
            {
              ...makeApiMessage("m-shared", "2026-08-25T10:00:00Z"),
              ...server,
            },
          ],
          has_more: false,
          next_cursor: null,
        })
        await act(async () => {
          await queryClient.invalidateQueries({ queryKey: ["messages", "chat-1"] })
        })

        await waitFor(() => expect(result.current.messages[0]).toMatchObject(expected))
      }
    )
  })

  describe("Blob URL lifecycle (regression)", () => {
    it("writes a deferred send result to the originating chat after a route switch", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer-1" }],
            unread_count: 0,
          },
          {
            id: "chat-2",
            participants: [{ id: "current-user-id" }, { id: "peer-2" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      let resolveSend:
        | ((value: {
            id: string
            chat_id: string
            sender_id: string
            content: string
            created_at: string
            read_status: boolean
            attachments: never[]
          }) => void)
        | undefined
      mocks.chatApi.sendMessage.mockReturnValue(
        new Promise((resolve) => {
          resolveSend = resolve
        })
      )
      const queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const localWrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      )
      const { result, rerender } = renderHook(() => useMessengerController(), {
        wrapper: localWrapper,
      })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      act(() => void result.current.handleSendMessage("deferred", []))
      mocks.paramsRef.current = { chatId: "chat-2" }
      rerender()
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-2"))

      resolveSend?.({
        id: "server-deferred",
        chat_id: "chat-1",
        sender_id: "current-user-id",
        content: "deferred",
        created_at: "2026-08-25T12:00:00Z",
        read_status: false,
        attachments: [],
      })

      await waitFor(() =>
        expect(
          queryClient
            .getQueryData<{ items: Array<{ id: string }> }>(["messages", "chat-1"])
            ?.items.map((message) => message.id)
        ).toContain("server-deferred")
      )
      expect(
        queryClient
          .getQueryData<{ items: Array<{ id: string }> }>(["messages", "chat-2"])
          ?.items.map((message) => message.id)
      ).not.toContain("server-deferred")
    })

    it("dispatches the optimistic message inside a React transition", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      act(() => void result.current.handleSendMessage("hello", []))

      expect(
        consoleError.mock.calls.some((call) =>
          String(call[0]).includes("optimistic state update occurred outside")
        )
      ).toBe(false)
    })

    it("creates ONE Blob URL per attached file in handleSendMessage", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      await waitFor(() => {
        expect(result.current.activeChat?.id).toBe("chat-1")
      })

      const file1 = new File(["a"], "a.png", { type: "image/png" })
      const file2 = new File(["b"], "b.png", { type: "image/png" })

      await act(async () => {
        result.current.handleSendMessage("hello", [file1, file2])
      })

      expect(mocks.createObjectURL).toHaveBeenCalledTimes(2)
      expect(mocks.createObjectURL).toHaveBeenCalledWith(file1)
      expect(mocks.createObjectURL).toHaveBeenCalledWith(file2)
    })

    it("revokes all tracked Blob URLs on mutation success", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      const file = new File(["a"], "a.png", { type: "image/png" })

      await act(async () => {
        result.current.handleSendMessage("hi", [file])
      })

      await waitFor(() => {
        expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:mock-url")
      })
    })

    it("revokes Blob URLs on mutation error", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.sendMessage.mockRejectedValue(new Error("network fail"))

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      const file = new File(["a"], "a.png", { type: "image/png" })

      await act(async () => {
        result.current.handleSendMessage("hi", [file])
      })

      await waitFor(() => {
        expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:mock-url")
      })
    })

    it("revokes outstanding Blob URLs on unmount", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const response: Message = {
        id: "server-unmounted",
        chat_id: "chat-1",
        sender_id: "current-user-id",
        content: "hi",
        created_at: "2026-08-25T12:00:00Z",
        read_status: false,
        attachments: [],
      }
      let resolveSend!: (value: Message) => void
      mocks.chatApi.sendMessage.mockReturnValue(
        new Promise<Message>((resolve) => {
          resolveSend = resolve
        })
      )

      const { result, unmount } = renderHook(() => useMessengerController(), { wrapper })
      const deliveries: Promise<boolean | string>[] = []
      let unmounted = false
      try {
        await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
        const file = new File(["a"], "a.png", { type: "image/png" })
        act(() => {
          deliveries.push(result.current.handleSendMessage("hi", [file]))
        })
        await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(1))
        mocks.revokeObjectURL.mockClear()
        unmount()
        unmounted = true
        expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:mock-url")
      } finally {
        if (!unmounted) unmount()
        await act(async () => {
          resolveSend(response)
          await Promise.allSettled(deliveries)
        })
      }
    })

    it("keeps concurrent sends' Blob URLs isolated until their own settlement or unmount", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.createObjectURL.mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second")
      const firstResponse: Message = {
        id: "server-first",
        chat_id: "chat-1",
        sender_id: "current-user-id",
        content: "first",
        created_at: "2026-08-25T12:00:00Z",
        read_status: false,
        attachments: [],
      }
      const secondResponse: Message = {
        ...firstResponse,
        id: "server-second",
        content: "second",
      }
      let resolveFirst!: (value: Message) => void
      let resolveSecond!: (value: Message) => void
      const firstSend = new Promise<Message>((resolve) => {
        resolveFirst = resolve
      })
      const secondSend = new Promise<Message>((resolve) => {
        resolveSecond = resolve
      })
      mocks.chatApi.sendMessage.mockReturnValueOnce(firstSend).mockReturnValueOnce(secondSend)

      const { result, unmount } = renderHook(() => useMessengerController(), { wrapper })
      const deliveries: Promise<boolean | string>[] = []
      let unmounted = false
      try {
        await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
        act(() => {
          deliveries.push(
            result.current.handleSendMessage("first", [
              new File(["a"], "a.png", { type: "image/png" }),
            ])
          )
          deliveries.push(
            result.current.handleSendMessage("second", [
              new File(["b"], "b.png", { type: "image/png" }),
            ])
          )
        })
        await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(2))
        await act(async () => {
          resolveFirst(firstResponse)
          await deliveries[0]
        })
        await waitFor(() => expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:first"))
        expect(mocks.revokeObjectURL).not.toHaveBeenCalledWith("blob:second")

        mocks.revokeObjectURL.mockClear()
        unmount()
        unmounted = true
        expect(mocks.revokeObjectURL).toHaveBeenCalledTimes(1)
        expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:second")
      } finally {
        if (!unmounted) unmount()
        await act(async () => {
          resolveFirst(firstResponse)
          resolveSecond(secondResponse)
          await Promise.allSettled(deliveries)
        })
      }
    })
  })

  describe("getOtherParticipant", () => {
    it("returns the participant who is NOT the current user", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      const peer = { id: "peer-id", full_name: "Peer" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [{ id: "chat-1", participants: [{ id: "current-user-id" }, peer], unread_count: 0 }],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      const other = result.current.getOtherParticipant(result.current.activeChat!)
      expect(other).toEqual(peer)
      expect(other?.id).not.toBe(mocks.testUser.id)
    })

    it("returns first non-self when current user is not in participants (edge case)", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      const peerA = { id: "peer-a" }
      const peerB = { id: "peer-b" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [{ id: "chat-1", participants: [peerA, peerB], unread_count: 0 }],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      const other = result.current.getOtherParticipant(result.current.activeChat!)
      expect(other).toEqual(peerA)
    })
  })

  describe("chat selection from URL params", () => {
    it("selectedChatId mirrors useParams.chatId synchronously on mount", () => {
      mocks.paramsRef.current = { chatId: "chat-from-url" }
      mocks.chatApi.getChat.mockResolvedValue({
        id: "chat-from-url",
        participants: [{ id: "current-user-id" }, { id: "peer" }],
        unread_count: 0,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      expect(result.current.selectedChatId).toBe("chat-from-url")
    })

    it("selectedChatId is null when useParams.chatId is undefined", () => {
      mocks.paramsRef.current = {}

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      expect(result.current.selectedChatId).toBeNull()
    })
  })

  describe("contacts derivation", () => {
    it("transforms chats into Contact[] with name/avatar/lastMessage from peer", async () => {
      mocks.paramsRef.current = {}
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [
              { id: "current-user-id" },
              { id: "peer", full_name: "Peer Name", avatar_url: "/peer.png" },
            ],
            unread_count: 5,
            last_message: { content: "last msg", created_at: new Date().toISOString() },
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      await waitFor(() => {
        expect(result.current.contacts).toHaveLength(1)
      })

      const contact = result.current.contacts[0]!
      expect(contact.id).toBe("chat-1")
      expect(contact.name).toBe("Peer Name")
      expect(contact.avatar).toBe("/peer.png")
      expect(contact.lastMessage).toBe("last msg")
      expect(contact.unread).toBe(5)
    })

    it("falls back to 'Unknown User' when peer has no full_name", async () => {
      mocks.paramsRef.current = {}
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.contacts).toHaveLength(1))
      // the DM no-name fallback moved from a hardcoded "Unknown
      // User" literal to t("messenger:unknownUser") (chatDisplayInfo). The mock
      // t(key) => key returns the key (file convention; see :433).
      expect(result.current.contacts[0]!.name).toBe("messenger:unknownUser")
    })

    it("renders a group chat with its name + member count, no presence", async () => {
      mocks.paramsRef.current = {}
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "group-1",
            chat_type: "group",
            name: "Project Alpha",
            participants: [{ id: "current-user-id" }, { id: "peer-a" }, { id: "peer-b" }],
            unread_count: 2,
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.contacts).toHaveLength(1))
      const contact = result.current.contacts[0]!
      expect(contact.isGroup).toBe(true)
      expect(contact.name).toBe("Project Alpha")
      expect(contact.memberCount).toBe(3)
      expect(contact.avatar).toBe("") // GroupAvatar renders the glyph, no photo
      expect(contact.online).toBe(false) // no per-user presence dot for a group
    })

    it("maps read receipts into seen-by counts for the current user's group message", async () => {
      const messageAt = new Date().toISOString()
      const receiptAt = new Date(Date.parse(messageAt) + 1_000).toISOString()
      mocks.paramsRef.current = { chatId: "group-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "group-1",
            chat_type: "group",
            name: "Project Alpha",
            participants: [{ id: "current-user-id" }, { id: "peer-a" }, { id: "peer-b" }],
            read_receipts: [{ user_id: "peer-a", last_read_at: receiptAt }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "group-msg-1",
            chat_id: "group-1",
            sender_id: "current-user-id",
            content: "hello group",
            created_at: messageAt,
            read_status: true,
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.messages[0]?.id).toBe("group-msg-1"))

      expect(result.current.messages[0]).toMatchObject({ seenByTotal: 2, seenByCount: 1 })
    })
  })

  describe("confirmDialog state machine", () => {
    it("handleClearChat opens dialog with warning variant + clean i18n keys", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      expect(result.current.confirmDialog).toBeNull()

      act(() => {
        result.current.handleClearChat()
      })

      // Removed defaultValue antipattern — title/message use ONLY
      // t(key) without positional fallback string. Mock t() passes keys
      // through verbatim, so assertions check key NAME without fallback.
      expect(result.current.confirmDialog).toEqual(
        expect.objectContaining({
          open: true,
          variant: "warning",
          title: "messenger:clearChatTitle",
          message: "messenger:confirmClear",
        })
      )
    })

    it("handleDeleteChat opens dialog with danger variant + clean i18n keys", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      act(() => {
        result.current.handleDeleteChat()
      })

      expect(result.current.confirmDialog).toEqual(
        expect.objectContaining({
          open: true,
          variant: "danger",
          title: "messenger:deleteChatTitle",
          message: "messenger:confirmDelete",
        })
      )
    })

    it("does NOT open dialog when no chat is selected", () => {
      mocks.paramsRef.current = {}

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      act(() => {
        result.current.handleClearChat()
      })

      expect(result.current.confirmDialog).toBeNull()
    })
  })

  // Inline edit + soft-delete (optimistic mutations). The
  // optimistic onMutate writes to the ["messages", chatId] cache which the
  // controller's messages query observes, so result.current.messages reflects
  // the optimistic value (and the rollback) without any refetch — exactly the
  // behaviour these tests assert. retry: 2 on the cache-assert describe blocks
  // matches the Blob-lifecycle pattern (Windows parallel-IPC flake).
  describe("inline edit state machine", () => {
    const seedSelectedChat = () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }

    it("handleEditMessage seeds editingMessageId + editingMessageContent", () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      act(() => result.current.handleEditMessage("msg-1", "hello"))
      expect(result.current.editingMessageId).toBe("msg-1")
      expect(result.current.editingMessageContent).toBe("hello")
    })

    it("handleCancelEdit clears the editor state", () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      act(() => result.current.handleEditMessage("msg-1", "hello"))
      act(() => result.current.handleCancelEdit())
      expect(result.current.editingMessageId).toBeNull()
      expect(result.current.editingMessageContent).toBe("")
    })

    it("handleSaveEdit closes the editor + skips the mutation on whitespace-only content", async () => {
      seedSelectedChat()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      act(() => result.current.handleEditMessage("msg-1", "x"))
      act(() => result.current.setEditingMessageContent("   "))
      act(() => result.current.handleSaveEdit("msg-1"))

      expect(result.current.editingMessageId).toBeNull()
      expect(mocks.chatApi.editMessage).not.toHaveBeenCalled()
    })
  })

  describe("optimistic edit/delete mutations", () => {
    const seedChatWithMessage = () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-1",
            chat_id: "chat-1",
            sender_id: "current-user-id",
            content: "original",
            created_at: new Date().toISOString(),
            read_status: false,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }

    it("optimistically updates content + editedAt on save (success)", async () => {
      seedChatWithMessage()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")?.text).toBe("original")
      )

      act(() => result.current.handleEditMessage("msg-1", "original"))
      act(() => result.current.setEditingMessageContent("edited!"))
      await act(async () => {
        result.current.handleSaveEdit("msg-1")
      })

      await waitFor(() => {
        const m = result.current.messages.find((msg) => msg.id === "msg-1")
        expect(m?.text).toBe("edited!")
        expect(m?.editedAt).toBeTruthy()
      })
      expect(mocks.chatApi.editMessage).toHaveBeenCalledWith("chat-1", "msg-1", "edited!")
    })

    it("rolls back content on edit mutation error", async () => {
      seedChatWithMessage()
      mocks.chatApi.editMessage.mockRejectedValue(new Error("network fail"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")?.text).toBe("original")
      )

      act(() => result.current.handleEditMessage("msg-1", "original"))
      act(() => result.current.setEditingMessageContent("edited!"))
      await act(async () => {
        result.current.handleSaveEdit("msg-1")
      })

      await waitFor(() => {
        const m = result.current.messages.find((msg) => msg.id === "msg-1")
        expect(m?.text).toBe("original")
        expect(m?.editedAt).toBeFalsy()
      })
    })

    it("handleDeleteMessage opens a danger confirm dialog with the i18n keys", async () => {
      seedChatWithMessage()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      act(() => result.current.handleDeleteMessage("msg-1"))

      expect(result.current.confirmDialog).toEqual(
        expect.objectContaining({
          open: true,
          variant: "danger",
          title: "messenger:deleteMessageTitle",
          message: "messenger:confirmDeleteMessage",
        })
      )
    })

    it("optimistically tombstones the message (deletedAt set + content cleared) on confirm (success)", async () => {
      seedChatWithMessage()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")?.text).toBe("original")
      )

      act(() => result.current.handleDeleteMessage("msg-1"))
      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() => {
        const m = result.current.messages.find((msg) => msg.id === "msg-1")
        expect(m?.deletedAt).toBeTruthy()
        expect(m?.text).toBe("")
      })
      expect(mocks.chatApi.deleteMessage).toHaveBeenCalledWith("chat-1", "msg-1")
    })

    it("leaves non-target messages unchanged during the optimistic delete", async () => {
      seedChatWithMessage()
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-1",
            chat_id: "chat-1",
            sender_id: "current-user-id",
            content: "target",
            created_at: new Date().toISOString(),
            read_status: false,
          },
          {
            id: "msg-2",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "keep me",
            created_at: new Date().toISOString(),
            read_status: false,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.messages).toHaveLength(2))

      act(() => result.current.handleDeleteMessage("msg-1"))
      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() => {
        expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe("")
        expect(result.current.messages.find((message) => message.id === "msg-2")?.text).toBe(
          "keep me"
        )
      })
    })

    it("rolls back the tombstone on delete mutation error", async () => {
      seedChatWithMessage()
      mocks.chatApi.deleteMessage.mockRejectedValue(new Error("fail"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")?.text).toBe("original")
      )

      act(() => result.current.handleDeleteMessage("msg-1"))
      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() => {
        const m = result.current.messages.find((msg) => msg.id === "msg-1")
        expect(m?.deletedAt).toBeFalsy()
        expect(m?.text).toBe("original")
      })
    })
  })

  // Emoji reaction toggle (optimistic). handleToggleReaction reads
  // currentlyReacted from the live ["messages", chatId] cache, then optimistically
  // flips the aggregate (count ±1 + reactedByMe) before the add/remove request.
  // The transform maps the cached API shape (reacted_by_me) to the UI shape
  // (reactedByMe), so result.current.messages reflects it without a refetch.
  describe("optimistic reaction toggle", () => {
    const seedChatWithReactions = (
      reactions?: Array<{ emoji: string; count: number; reacted_by_me: boolean }>
    ) => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-1",
            chat_id: "chat-1",
            sender_id: "current-user-id",
            content: "hi",
            created_at: new Date().toISOString(),
            read_status: false,
            ...(reactions ? { reactions } : {}),
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }

    it("adds a reaction (count 1 + reactedByMe) + calls addReaction when not yet reacted", async () => {
      seedChatWithReactions()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")).toBeTruthy()
      )

      await act(async () => {
        result.current.handleToggleReaction("msg-1", "👍")
      })

      await waitFor(() => {
        const r = result.current.messages.find((m) => m.id === "msg-1")?.reactions
        expect(r).toEqual([{ emoji: "👍", count: 1, reactedByMe: true }])
      })
      expect(mocks.chatApi.addReaction).toHaveBeenCalledWith("chat-1", "msg-1", "👍")
      expect(mocks.chatApi.removeReaction).not.toHaveBeenCalled()
    })

    it("removes a reaction + calls removeReaction when already reacted", async () => {
      seedChatWithReactions([{ emoji: "👍", count: 1, reacted_by_me: true }])
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")?.reactions).toEqual([
          { emoji: "👍", count: 1, reactedByMe: true },
        ])
      )

      await act(async () => {
        result.current.handleToggleReaction("msg-1", "👍")
      })

      await waitFor(() => {
        const r = result.current.messages.find((m) => m.id === "msg-1")?.reactions
        expect(r).toEqual([])
      })
      expect(mocks.chatApi.removeReaction).toHaveBeenCalledWith("chat-1", "msg-1", "👍")
      expect(mocks.chatApi.addReaction).not.toHaveBeenCalled()
    })

    it("decrements an existing multi-count reaction without removing it", async () => {
      seedChatWithReactions([{ emoji: "👍", count: 2, reacted_by_me: true }])
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")?.reactions).toEqual([
          { emoji: "👍", count: 2, reactedByMe: true },
        ])
      )

      await act(async () => {
        result.current.handleToggleReaction("msg-1", "👍")
      })

      await waitFor(() => {
        expect(result.current.messages.find((m) => m.id === "msg-1")?.reactions).toEqual([
          { emoji: "👍", count: 1, reactedByMe: false },
        ])
      })
    })

    it("increments an existing reaction owned by another user", async () => {
      seedChatWithReactions([{ emoji: "👍", count: 2, reacted_by_me: false }])
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")?.reactions).toEqual([
          { emoji: "👍", count: 2, reactedByMe: false },
        ])
      )

      await act(async () => {
        result.current.handleToggleReaction("msg-1", "👍")
      })

      await waitFor(() => {
        expect(result.current.messages.find((m) => m.id === "msg-1")?.reactions).toEqual([
          { emoji: "👍", count: 3, reactedByMe: true },
        ])
      })
    })

    it("does not alter a non-target message during the optimistic reaction update", async () => {
      seedChatWithReactions([])
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-1",
            chat_id: "chat-1",
            sender_id: "current-user-id",
            content: "target",
            created_at: new Date().toISOString(),
            read_status: false,
            reactions: [],
          },
          {
            id: "msg-2",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "other",
            created_at: new Date().toISOString(),
            read_status: false,
            reactions: [{ emoji: "❤️", count: 2, reacted_by_me: false }],
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.messages).toHaveLength(2))

      await act(async () => {
        result.current.handleToggleReaction("msg-1", "👍")
      })

      await waitFor(() => {
        expect(
          result.current.messages.find((message) => message.id === "msg-2")?.reactions
        ).toEqual([{ emoji: "❤️", count: 2, reactedByMe: false }])
      })
    })

    it("rolls back the optimistic reaction on mutation error", async () => {
      seedChatWithReactions([])
      mocks.chatApi.addReaction.mockRejectedValue(new Error("network fail"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")?.reactions).toEqual([])
      )

      await act(async () => {
        result.current.handleToggleReaction("msg-1", "👍")
      })

      await waitFor(() => {
        const r = result.current.messages.find((m) => m.id === "msg-1")?.reactions
        expect(r).toEqual([])
      })
    })
  })

  // Date dividers + sender grouping. Freeze `Date` to midday so
  // calendar-day comparisons are deterministic with zero midnight straddle.
  describe("date dividers + sender grouping", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date("2026-08-25T15:00:00Z"))
    })

    afterEach(() => {
      vi.useRealTimers()
    })
    const seedChatWithMessages = (
      items: Array<{ id: string; sender_id: string; content: string; created_at: string }>
    ) => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: items.map((it) => ({ ...it, chat_id: "chat-1", read_status: false })),
        has_more: false,
        next_cursor: null,
      })
    }

    it("marks a date divider + group start on the first message of each calendar day", async () => {
      const now = new Date()
      const yesterdayNoon = new Date(now)
      yesterdayNoon.setDate(now.getDate() - 1)
      yesterdayNoon.setHours(12, 0, 0, 0)
      const today9 = new Date(now)
      today9.setHours(9, 0, 0, 0)
      const today902 = new Date(today9)
      today902.setMinutes(2)
      seedChatWithMessages([
        {
          id: "A",
          sender_id: "current-user-id",
          content: "a",
          created_at: yesterdayNoon.toISOString(),
        },
        { id: "B", sender_id: "current-user-id", content: "b", created_at: today9.toISOString() },
        { id: "C", sender_id: "current-user-id", content: "c", created_at: today902.toISOString() },
      ])

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.messages).toHaveLength(3))
      const get = (id: string) => result.current.messages.find((m) => m.id === id)

      // A — first message: divider (yesterday label) + group start.
      expect(get("A")?.showDateDivider).toBe(true)
      expect(get("A")?.isGroupStart).toBe(true)
      expect(get("A")?.dateLabel).toBe("messenger:dateDivider.yesterday")
      // B — new calendar day: divider (today label) + group start.
      expect(get("B")?.showDateDivider).toBe(true)
      expect(get("B")?.isGroupStart).toBe(true)
      expect(get("B")?.dateLabel).toBe("messenger:dateDivider.today")
      // C — same day + same sender within 5min: no divider, grouped.
      expect(get("C")?.showDateDivider).toBe(false)
      expect(get("C")?.isGroupStart).toBe(false)
      expect(get("C")?.dateLabel).toBeUndefined()
    })

    it("starts a new group on a different sender or a > 5min gap (same day)", async () => {
      const now = new Date()
      const base = new Date(now)
      base.setHours(9, 0, 0, 0)
      const at = (mins: number) => {
        const d = new Date(base)
        d.setMinutes(mins)
        return d.toISOString()
      }
      seedChatWithMessages([
        { id: "M1", sender_id: "current-user-id", content: "1", created_at: at(0) },
        { id: "M2", sender_id: "current-user-id", content: "2", created_at: at(1) },
        { id: "M3", sender_id: "peer", content: "3", created_at: at(2) },
        { id: "M4", sender_id: "peer", content: "4", created_at: at(15) },
      ])

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.messages).toHaveLength(4))
      const get = (id: string) => result.current.messages.find((m) => m.id === id)

      expect(get("M1")?.isGroupStart).toBe(true) // first
      expect(get("M2")?.isGroupStart).toBe(false) // same sender, +1min
      expect(get("M3")?.isGroupStart).toBe(true) // different sender
      expect(get("M4")?.isGroupStart).toBe(true) // same sender as M3 but +13min gap
      // All same calendar day → only the first message shows a divider.
      expect(get("M1")?.showDateDivider).toBe(true)
      expect(get("M2")?.showDateDivider).toBe(false)
      expect(get("M3")?.showDateDivider).toBe(false)
      expect(get("M4")?.showDateDivider).toBe(false)
    })

    it("uses an absolute localized date label for messages older than yesterday", async () => {
      const now = new Date()
      const lastWeek = new Date(now)
      lastWeek.setDate(now.getDate() - 7)
      lastWeek.setHours(12, 0, 0, 0)
      seedChatWithMessages([
        {
          id: "OLD",
          sender_id: "current-user-id",
          content: "old",
          created_at: lastWeek.toISOString(),
        },
      ])

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.messages).toHaveLength(1))
      const old = result.current.messages.find((m) => m.id === "OLD")

      expect(old?.showDateDivider).toBe(true)
      expect(old?.isGroupStart).toBe(true)
      // Absolute formatted date — NOT the relative today/yesterday i18n keys.
      expect(old?.dateLabel).toBeTruthy()
      expect(old?.dateLabel).not.toBe("messenger:dateDivider.today")
      expect(old?.dateLabel).not.toBe("messenger:dateDivider.yesterday")
    })

    // Stage-4 review: message times, day dividers and the chat list follow the
    // campus zone like the news and the dashboard, not the browser's own clock.
    describe("campus display zone", () => {
      const BaseWrapper = wrapper
      const campusWrapper = (timeZone: string) =>
        function CampusWrapper({ children }: { children: ReactNode }) {
          return (
            <CampusTimezoneProvider timeZone={timeZone}>
              <BaseWrapper>{children}</BaseWrapper>
            </CampusTimezoneProvider>
          )
        }

      afterEach(() => {
        vi.useRealTimers()
      })

      it.each([
        {
          campusZone: "UTC",
          evening: { dateLabel: "messenger:dateDivider.today", timestamp: "20:00" },
          nearMidnight: { showDateDivider: false, dateLabel: undefined, timestamp: "23:46" },
        },
        {
          campusZone: "Europe/Moscow",
          evening: { dateLabel: "messenger:dateDivider.yesterday", timestamp: "23:00" },
          nearMidnight: {
            showDateDivider: true,
            dateLabel: "messenger:dateDivider.today",
            timestamp: "02:46",
          },
        },
      ])(
        "groups and times messages by the $campusZone campus day",
        async ({ campusZone, evening, nearMidnight }) => {
          vi.useFakeTimers({ toFake: ["Date"] })
          vi.setSystemTime(new Date("2026-12-01T23:50:00.000Z"))
          seedChatWithMessages([
            {
              id: "EVENING",
              sender_id: "peer",
              content: "evening",
              created_at: "2026-12-01T20:00:00.000Z",
            },
            {
              id: "NEAR_MIDNIGHT",
              sender_id: "peer",
              content: "near midnight",
              created_at: "2026-12-01T23:46:00.000Z",
            },
          ])
          mocks.chatApi.getChats.mockResolvedValue({
            items: [
              {
                id: "chat-1",
                participants: [{ id: "current-user-id" }, { id: "peer" }],
                unread_count: 0,
                last_message: { content: "near midnight", created_at: "2026-12-01T23:46:00.000Z" },
              },
            ],
            has_more: false,
            next_cursor: null,
          })

          const { result } = renderHook(() => useMessengerController(), {
            wrapper: campusWrapper(campusZone),
          })
          await waitFor(() => expect(result.current.messages).toHaveLength(2))
          const get = (id: string) => result.current.messages.find((m) => m.id === id)

          expect(get("EVENING")).toMatchObject({ showDateDivider: true, ...evening })
          expect(get("NEAR_MIDNIGHT")).toMatchObject(nearMidnight)
          await waitFor(() => expect(result.current.contacts).toHaveLength(1))
          expect(result.current.contacts[0]!.lastMessageTime).toBe(nearMidnight.timestamp)
        }
      )

      it("labels an older campus day with its localized date", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(new Date("2026-12-01T23:50:00.000Z"))
        seedChatWithMessages([
          {
            id: "OLDER",
            sender_id: "peer",
            content: "older",
            created_at: "2026-11-29T22:30:00.000Z",
          },
        ])

        const { result } = renderHook(() => useMessengerController(), {
          wrapper: campusWrapper("Europe/Moscow"),
        })
        await waitFor(() => expect(result.current.messages).toHaveLength(1))

        // 22:30Z on 29 November is 01:30 on 30 November in Moscow.
        expect(result.current.messages[0]).toMatchObject({
          dateLabel: "November 30, 2026",
          timestamp: "01:30",
        })
      })
    })
  })
})

describe("concurrent HTTP send ordering", () => {
  const apiMessage = (
    id: string,
    content: string,
    createdAt: string,
    overrides: Partial<Message> = {}
  ): Message => ({
    id,
    chat_id: "chat-1",
    sender_id: "current-user-id",
    content,
    created_at: createdAt,
    read_status: false,
    attachments: [],
    ...overrides,
  })

  const startSendHarness = (response: Message) => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [
        {
          id: "chat-1",
          participants: [{ id: "current-user-id" }, { id: "peer" }],
          unread_count: 0,
        },
      ],
      has_more: false,
      next_cursor: null,
    })
    let resolveResponse!: (value: Message) => void
    const responsePromise = new Promise<Message>((resolve) => {
      resolveResponse = resolve
    })
    mocks.chatApi.sendMessage.mockReset().mockReturnValueOnce(responsePromise)
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    })
    const localWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, unmount } = renderHook(() => useMessengerController(), {
      wrapper: localWrapper,
    })
    const deliveries: Promise<boolean | string>[] = []
    const startSend = (content: string) => {
      act(() => {
        deliveries.push(result.current.handleSendMessage(content, []))
      })
    }
    const settle = () =>
      act(async () => {
        resolveResponse(response)
        await Promise.allSettled(deliveries)
      })
    const dispose = async () => {
      try {
        await settle()
      } finally {
        unmount()
        queryClient.clear()
        mocks.chatApi.sendMessage.mockReset()
      }
    }
    return { queryClient, result, startSend, settle, dispose }
  }

  it.each([
    {
      name: "reverse completion",
      firstId: "server-first",
      secondId: "server-second",
      firstAt: "2026-08-25T12:00:00Z",
      secondAt: "2026-08-25T12:00:01Z",
    },
    {
      name: "microsecond precision",
      firstId: "z-earlier",
      secondId: "a-later",
      firstAt: "2026-08-25T12:00:00.123001Z",
      secondAt: "2026-08-25T12:00:00.123999Z",
    },
    {
      name: "equal-instant ID tie",
      firstId: "a-tie",
      secondId: "b-tie",
      firstAt: "2026-08-25T12:00:00.123002Z",
      secondAt: "2026-08-25T12:00:00.123002Z",
    },
  ])("orders messages for $name", async ({ firstId, secondId, firstAt, secondAt }) => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [
        {
          id: "chat-1",
          participants: [{ id: "current-user-id" }, { id: "peer" }],
          unread_count: 0,
        },
      ],
      has_more: false,
      next_cursor: null,
    })
    const existing = apiMessage("history", "history", "2026-08-25T11:59:00Z", {
      sender_id: "peer",
    })
    const firstResponse = apiMessage(firstId, "first", firstAt)
    const secondResponse = apiMessage(secondId, "second", secondAt, {
      read_status: true,
      read_at: "2026-08-25T12:01:00Z",
      edited_at: "2026-08-25T12:01:01Z",
      deleted_at: null,
      attachments: [
        {
          id: "attachment-second",
          url: "/files/second.png",
          file_type: "image",
          filename: "second.png",
          size: 12,
        },
      ],
      reactions: [{ emoji: "👍", count: 1, reacted_by_me: true }],
      reply_to: {
        id: "quoted-message",
        sender_id: "peer",
        sender_name: "Peer",
        content: "quoted text",
        deleted_at: null,
      },
      forwarded_from_name: "Forwarded Peer",
    })
    let resolveFirst!: (value: Message) => void
    let resolveSecond!: (value: Message) => void
    const firstSend = new Promise<Message>((resolve) => {
      resolveFirst = resolve
    })
    const secondSend = new Promise<Message>((resolve) => {
      resolveSecond = resolve
    })
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    })
    const localWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const deliveries: Promise<boolean | string>[] = []
    let unmount: (() => void) | undefined

    try {
      mocks.chatApi.sendMessage
        .mockReset()
        .mockReturnValueOnce(firstSend)
        .mockReturnValueOnce(secondSend)
      const hook = renderHook(() => useMessengerController(), { wrapper: localWrapper })
      unmount = hook.unmount
      const { result } = hook
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      await waitFor(() => expect(queryClient.getQueryData(["messages", "chat-1"])).toBeDefined())
      act(() => {
        queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
          items: [existing],
          has_more: true,
          next_cursor: "history-cursor",
        })
      })
      await waitFor(() => expect(result.current.messages.map(({ id }) => id)).toEqual(["history"]))
      const seed = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])?.items[0]
      expect(seed?.id).toBe("history")

      act(() => {
        deliveries.push(result.current.handleSendMessage("first", []))
        deliveries.push(result.current.handleSendMessage("second", []))
      })
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(2))
      await waitFor(() =>
        expect(result.current.messages.filter(({ id }) => id !== "history")).toHaveLength(2)
      )
      const optimisticMessages = result.current.messages.filter(({ id }) => id !== "history")
      expect(optimisticMessages.map(({ text }) => text)).toEqual(
        expect.arrayContaining(["first", "second"])
      )
      const optimisticIds = optimisticMessages.map(({ id }) => id)
      const idempotencyKeys = mocks.chatApi.sendMessage.mock.calls.map((call) => String(call[4]))
      expect(new Set(optimisticIds).size).toBe(2)
      expect(new Set(idempotencyKeys).size).toBe(2)
      for (const key of idempotencyKeys) expect(optimisticIds).not.toContain(key)
      await act(async () => {
        resolveSecond(secondResponse)
        await deliveries[1]
      })
      await waitFor(() =>
        expect(
          queryClient
            .getQueryData<MessagesListResponse>(["messages", "chat-1"])
            ?.items.map(({ id }) => id)
        ).toEqual(["history", secondId])
      )
      await act(async () => {
        resolveFirst(firstResponse)
        await deliveries[0]
      })
      await waitFor(() =>
        expect(result.current.messages.map(({ id }) => id)).toEqual(["history", firstId, secondId])
      )
      const cached = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])
      expect(cached?.items.map(({ id }) => id)).toEqual(["history", firstId, secondId])
      expect(cached?.items.map(({ created_at }) => created_at)).toEqual([
        existing.created_at,
        firstAt,
        secondAt,
      ])
      expect(cached).toMatchObject({ has_more: true, next_cursor: "history-cursor" })
      expect(cached?.items[0]).toBe(seed)
      expect(cached?.items[1]).toMatchObject(firstResponse)
      expect(cached?.items[2]).toMatchObject(secondResponse)
      for (const id of optimisticIds) {
        expect(result.current.messages.map((message) => message.id)).not.toContain(id)
      }
      expect(result.current.messages.map(({ id, text }) => ({ id, text }))).toEqual([
        { id: "history", text: "history" },
        { id: firstId, text: "first" },
        { id: secondId, text: "second" },
      ])
      expect(result.current.messages.find(({ id }) => id === secondId)).toMatchObject({
        status: "read",
        readAt: "2026-08-25T12:01:00Z",
        editedAt: "2026-08-25T12:01:01Z",
        deletedAt: null,
        attachments: [
          {
            id: "attachment-second",
            url: "/files/second.png",
            type: "image",
            name: "second.png",
            size: 12,
          },
        ],
        reactions: [{ emoji: "👍", count: 1, reactedByMe: true }],
        replyTo: {
          id: "quoted-message",
          senderName: "Peer",
          isMe: false,
          text: "quoted text",
          deletedAt: null,
        },
        forwardedFromName: "Forwarded Peer",
      })
    } finally {
      try {
        await act(async () => {
          resolveFirst(firstResponse)
          resolveSecond(secondResponse)
          await Promise.allSettled(deliveries)
        })
      } finally {
        unmount?.()
        queryClient.clear()
        mocks.chatApi.sendMessage.mockReset()
      }
    }
  })

  it("retains more than 200 cached items and the cursor after an HTTP send", async () => {
    const response = apiMessage("server-new", "new message", "2026-08-25T00:01:00.500000Z")
    const { queryClient, result, startSend, settle, dispose } = startSendHarness(response)
    try {
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      await waitFor(() => expect(queryClient.getQueryData(["messages", "chat-1"])).toBeDefined())
      const retainedItems = Array.from({ length: 205 }, (_, index) =>
        apiMessage(
          `cached-${String(index).padStart(3, "0")}`,
          `cached ${index}`,
          new Date(Date.UTC(2026, 7, 25, 0, 0, index)).toISOString(),
          { sender_id: "peer" }
        )
      )
      act(() => {
        queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
          items: retainedItems,
          has_more: true,
          next_cursor: "history-cursor",
        })
      })
      await waitFor(() => expect(result.current.messages).toHaveLength(retainedItems.length))
      startSend("new message")
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(1))
      await settle()

      const expected = [...retainedItems.slice(0, 61), response, ...retainedItems.slice(61)]
      const cached = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])
      expect(cached?.items).toEqual(expected)
      expect(cached).toMatchObject({ has_more: true, next_cursor: "history-cursor" })
      await waitFor(() =>
        expect(result.current.messages.map(({ id }) => id)).toEqual(expected.map(({ id }) => id))
      )
    } finally {
      await dispose()
    }
  })

  it.each([
    { cachedAt: "invalid-cached", incomingAt: "2026-08-25T11:00:00Z" },
    { cachedAt: "2026-08-25T12:00:00Z", incomingAt: "invalid-incoming" },
    { cachedAt: "invalid-cached", incomingAt: "invalid-incoming" },
  ])("keeps arrival order for $cachedAt / $incomingAt", async ({ cachedAt, incomingAt }) => {
    const cachedMessage = apiMessage("z-cached", "cached message", cachedAt, { sender_id: "peer" })
    const response = apiMessage("a-http", "incoming message", incomingAt)
    const { queryClient, result, startSend, settle, dispose } = startSendHarness(response)
    try {
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      await waitFor(() => expect(queryClient.getQueryData(["messages", "chat-1"])).toBeDefined())
      act(() => {
        queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
          items: [cachedMessage],
          has_more: true,
          next_cursor: "history-cursor",
        })
      })
      await waitFor(() =>
        expect(result.current.messages.map(({ id }) => id)).toEqual([cachedMessage.id])
      )
      startSend("incoming message")
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(1))
      await settle()

      const expectedIds = [cachedMessage.id, response.id]
      const cached = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])
      expect(cached?.items).toEqual([cachedMessage, response])
      expect(cached).toMatchObject({ has_more: true, next_cursor: "history-cursor" })
      await waitFor(() => expect(result.current.messages.map(({ id }) => id)).toEqual(expectedIds))
    } finally {
      await dispose()
    }
  })

  it("keeps a same-id live cache record when its HTTP send resolves", async () => {
    const response = apiMessage("server-shared", "stale HTTP body", "2026-08-25T12:00:01Z")
    const liveMessage = apiMessage("server-shared", "live cache body", "2026-08-25T12:00:00Z", {
      read_status: true,
      read_at: "2026-08-25T12:01:00Z",
      edited_at: "2026-08-25T12:02:00Z",
      attachments: [
        {
          id: "live-attachment",
          url: "/files/live.txt",
          file_type: "file",
          filename: "live.txt",
          size: 9,
        },
      ],
      reactions: [{ emoji: "👍", count: 2, reacted_by_me: true }],
      forwarded_from_name: "Live Peer",
    })
    const { queryClient, result, startSend, settle, dispose } = startSendHarness(response)
    try {
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      await waitFor(() => expect(queryClient.getQueryData(["messages", "chat-1"])).toBeDefined())
      startSend("outgoing message")
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(1))
      act(() => {
        queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
          items: [liveMessage],
          has_more: true,
          next_cursor: "history-cursor",
        })
      })
      const before = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])
      await settle()

      const cached = queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])
      expect(cached).toBe(before)
      expect(cached?.items).toEqual([liveMessage])
      expect(cached).toMatchObject({ has_more: true, next_cursor: "history-cursor" })
      await waitFor(() =>
        expect(result.current.messages.map(({ id }) => id)).toEqual([liveMessage.id])
      )
      expect(result.current.messages[0]).toMatchObject({
        id: liveMessage.id,
        text: liveMessage.content,
        status: "read",
        readAt: liveMessage.read_at,
        editedAt: liveMessage.edited_at,
        attachments: [
          {
            id: "live-attachment",
            url: "/files/live.txt",
            type: "file",
            name: "live.txt",
            size: 9,
          },
        ],
        reactions: [{ emoji: "👍", count: 2, reactedByMe: true }],
        forwardedFromName: "Live Peer",
      })
    } finally {
      await dispose()
    }
  })
})

describe("chat list errors", () => {
  it("reports a chat list that never arrived", async () => {
    mocks.chatApi.getChats.mockRejectedValue(new Error("down"))
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    await waitFor(() => expect(result.current.chatsError).toBe(true))
  })

  it("keeps the list on screen when a reread fails", async () => {
    const chat = { id: "chat-1", participants: [{ id: "current-user-id" }, { id: "peer" }] }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [chat],
      has_more: false,
      next_cursor: null,
    })
    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.contacts).toHaveLength(1))

    mocks.chatApi.getChats.mockRejectedValue(new Error("down"))
    await act(async () => {
      await result.current.refetchChats()
    })

    await waitFor(() => expect(activeQueryClient.getQueryState(["chats"])?.status).toBe("error"))
    expect(result.current.chatsError).toBe(false)
    expect(result.current.contacts).toHaveLength(1)
  })
})
