import { act, render, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useEffect, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PresenceStatus } from "@/api/chat"
import { onRoomRevocation } from "@/hooks/roomRevocation"
import type { UseChatWebSocketOptions } from "@/hooks/useChatWebSocket"
import type { MessengerContextType } from "../MessengerContextCore"

interface MockAuthState {
  isAuth: boolean
  user?: { id: string } | null
}

interface RawReceipt {
  user_id: string
  last_read_at: string
}

interface RawChat {
  id: string
  participants?: Array<{ id: string } | null>
  unread_count?: number
  presence?: Record<string, PresenceStatus | null> | null
  read_receipts?: Array<RawReceipt | null>
}

interface RawChatsList {
  items: unknown[]
  has_more: boolean
  next_cursor: string | null
}

const mocks = vi.hoisted(() => ({
  useChatWebSocket: vi.fn<
    (options: UseChatWebSocketOptions) => {
      isConnected: boolean
      tooManyTabs?: boolean
      admittedRoom: string | null
      sendTyping: ReturnType<typeof vi.fn>
      sendJoin: ReturnType<typeof vi.fn>
      sendLeave: ReturnType<typeof vi.fn>
      getTypingUsersForChat: ReturnType<typeof vi.fn>
    }
  >(),
  useAuth: vi.fn<() => MockAuthState>(),
  getChats: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}))

vi.mock("@/hooks/useChatWebSocket", () => ({
  useChatWebSocket: mocks.useChatWebSocket,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: mocks.useAuth,
}))

vi.mock("@/api/chat", () => ({
  chatApi: {
    getChats: mocks.getChats,
  },
}))

import { MessengerProvider, useMessenger } from "../MessengerContext"
import { deferred } from "@/tests/helpers/testHarness"

function isRawChat(value: unknown): value is RawChat {
  return typeof value === "object" && value !== null && "id" in value
}

function getChatAt(list: RawChatsList | undefined, index: number): RawChat | undefined {
  const item = list?.items[index]
  return isRawChat(item) ? item : undefined
}

function createNoShareClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: Infinity,
        structuralSharing: false,
      },
    },
  })
}

function getLatestWsOptions(): UseChatWebSocketOptions {
  const latestCall = mocks.useChatWebSocket.mock.calls.at(-1)
  if (!latestCall) {
    throw new Error("Expected useChatWebSocket to have been called")
  }
  return latestCall[0]
}

function invokePresenceRaw(...args: unknown[]) {
  const handler = getLatestWsOptions().onPresenceUpdate
  if (!handler) {
    throw new Error("Expected onPresenceUpdate handler to be registered")
  }
  Reflect.apply(handler, undefined, args)
}

function invokeReadRaw(...args: unknown[]) {
  const handler = getLatestWsOptions().onRead
  if (!handler) {
    throw new Error("Expected onRead handler to be registered")
  }
  Reflect.apply(handler, undefined, args)
}

function MessengerConsumer({ onValue }: { onValue: (value: MessengerContextType) => void }) {
  const value = useMessenger()
  useEffect(() => {
    onValue(value)
  }, [onValue, value])
  return null
}

describe("MessengerContext edge contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
    mocks.useChatWebSocket.mockReturnValue({
      isConnected: true,
      admittedRoom: null,
      sendTyping: vi.fn(),
      sendJoin: vi.fn(),
      sendLeave: vi.fn(),
      getTypingUsersForChat: vi.fn().mockReturnValue([]),
    })
    mocks.getChats.mockResolvedValue({
      items: [],
      has_more: false,
      next_cursor: null,
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  describe("validation boundaries for presence and read payloads", () => {
    it("rejects empty ids, length-40 ids, and non-string array timestamps while accepting max valid lengths", () => {
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const { result } = renderHook(() => useMessenger(), { wrapper })

      const exactMaxRejectedId = "u".repeat(40)
      const exactMaxAcceptedId = "u".repeat(39)
      const exactMaxAcceptedTimestamp = "t".repeat(49)

      act(() => {
        invokePresenceRaw("", true, null)
        invokePresenceRaw(exactMaxRejectedId, true, null)
        invokePresenceRaw("peer-arr", true, [])
      })

      expect(Object.keys(result.current.presenceMap)).toEqual([])
      expect(Object.prototype.hasOwnProperty.call(result.current.presenceMap, "")).toBe(false)
      expect(result.current.presenceMap[exactMaxRejectedId]).toBeUndefined()
      expect(result.current.presenceMap["peer-arr"]).toBeUndefined()

      act(() => {
        invokePresenceRaw(exactMaxAcceptedId, true, exactMaxAcceptedTimestamp)
      })

      expect(result.current.presenceMap[exactMaxAcceptedId]).toEqual({
        active: true,
        last_seen_at: exactMaxAcceptedTimestamp,
      })

      queryClient.clear()
    })

    it("handles null chat.presence, null status entries, and 49/50 char last_seen_at limits on fetched chats", async () => {
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const tooLongTimestamp = "x".repeat(50)
      const maxValidTimestamp = "x".repeat(49)

      mocks.getChats.mockResolvedValue({
        items: [
          {
            id: "c-null-presence",
            participants: [{ id: "peer-null" }],
            unread_count: 0,
            presence: null,
          },
          {
            id: "c-mixed-presence",
            participants: [{ id: "peer-valid" }],
            unread_count: 0,
            presence: {
              nullStatus: null,
              tooLong: { active: true, last_seen_at: tooLongTimestamp },
              maxValid: { active: false, last_seen_at: maxValidTimestamp },
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })

      await waitFor(() =>
        expect(result.current.presenceMap.maxValid).toEqual({
          active: false,
          last_seen_at: maxValidTimestamp,
        })
      )
      expect(result.current.presenceMap.nullStatus).toBeUndefined()
      expect(result.current.presenceMap.tooLong).toBeUndefined()

      // Live presence update on a chat whose cached presence is null must initialize a fresh map safely
      act(() => {
        invokePresenceRaw("peer-null", true, null)
      })
      const cached = queryClient.getQueryData<RawChatsList>(["chats"])
      const firstChat = getChatAt(cached, 0)
      expect(firstChat?.presence?.["peer-null"]).toEqual({ active: true, last_seen_at: null })

      queryClient.clear()
    })

    it("skips fetched presence whose last seen time is missing or not text", async () => {
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )
      mocks.getChats.mockResolvedValue({
        items: [
          {
            id: "c-odd-presence",
            participants: [{ id: "peer-ok" }],
            unread_count: 0,
            presence: {
              neverSeen: { active: true },
              listSeen: { active: true, last_seen_at: [] },
              textSeen: { active: false, last_seen_at: "2026-08-01T10:00:00Z" },
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })

      await waitFor(() =>
        expect(result.current.presenceMap.textSeen).toEqual({
          active: false,
          last_seen_at: "2026-08-01T10:00:00Z",
        })
      )
      expect(result.current.presenceMap.neverSeen).toBeUndefined()
      expect(result.current.presenceMap.listSeen).toBeUndefined()

      queryClient.clear()
    })

    it("ignores a read time that is not text", () => {
      const pendingChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValue(pendingChats.promise)
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )
      queryClient.setQueryData(["chats", "chat-1"], {
        id: "chat-1",
        participants: [],
        unread_count: 0,
        read_receipts: [],
      })
      queryClient.setQueryData(["chats"], {
        items: [{ id: "chat-1", participants: [], unread_count: 0, read_receipts: [] }],
        has_more: false,
        next_cursor: null,
      })

      renderHook(() => useMessenger(), { wrapper })

      act(() => {
        invokeReadRaw("chat-1", "user-b", 1_700_000_000)
        invokeReadRaw("chat-1", "user-b", { length: 3 })
      })

      expect(queryClient.getQueryData<RawChat>(["chats", "chat-1"])?.read_receipts).toEqual([])
      const list = queryClient.getQueryData<RawChatsList>(["chats"])
      expect(getChatAt(list, 0)?.read_receipts).toEqual([])

      queryClient.clear()
    })

    it("passes a room that the hub revoked on to whoever shows it", () => {
      mocks.getChats.mockReturnValue(deferred<RawChatsList>().promise)
      const queryClient = createNoShareClient()
      const revoked = vi.fn()
      const unsubscribe = onRoomRevocation(revoked)
      render(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{null}</MessengerProvider>
        </QueryClientProvider>
      )

      getLatestWsOptions().onRoomAccessRevoked?.("chat-1")
      unsubscribe()
      getLatestWsOptions().onRoomAccessRevoked?.("chat-2")

      expect(revoked.mock.calls).toEqual([["chat-1"]])
      queryClient.clear()
    })

    it("rejects unsafe chatId, unsafe userId, and 64-char readAt in onRead while accepting 63-char values", () => {
      const pendingChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValue(pendingChats.promise)
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const unsafeChatId = "c".repeat(64)
      const safeChatId = "c".repeat(63)
      const unsafeUserId = "u".repeat(64)
      const safeUserId = "u".repeat(63)
      const tooLongReadAt = "r".repeat(64)
      const maxValidReadAt = "r".repeat(63)

      queryClient.setQueryData(["chats", unsafeChatId], {
        id: unsafeChatId,
        participants: [],
        unread_count: 0,
        read_receipts: [],
      })
      queryClient.setQueryData(["chats", safeChatId], {
        id: safeChatId,
        participants: [],
        unread_count: 0,
        read_receipts: [],
      })
      queryClient.setQueryData(["chats"], {
        items: [
          { id: unsafeChatId, participants: [], unread_count: 0, read_receipts: [] },
          { id: safeChatId, participants: [], unread_count: 0, read_receipts: [] },
        ],
        has_more: false,
        next_cursor: null,
      })

      renderHook(() => useMessenger(), { wrapper })

      act(() => {
        // Unsafe chatId + valid userId
        invokeReadRaw(unsafeChatId, safeUserId, maxValidReadAt)
        // Valid chatId + unsafe userId
        invokeReadRaw(safeChatId, unsafeUserId, maxValidReadAt)
        // Valid ids + boundary-rejected 64-char readAt
        invokeReadRaw(safeChatId, safeUserId, tooLongReadAt)
      })

      expect(queryClient.getQueryData<RawChat>(["chats", unsafeChatId])?.read_receipts).toEqual([])
      expect(queryClient.getQueryData<RawChat>(["chats", safeChatId])?.read_receipts).toEqual([])
      const listAfterReject = queryClient.getQueryData<RawChatsList>(["chats"])
      expect(getChatAt(listAfterReject, 0)?.read_receipts).toEqual([])
      expect(getChatAt(listAfterReject, 1)?.read_receipts).toEqual([])

      act(() => {
        invokeReadRaw(safeChatId, safeUserId, maxValidReadAt)
      })

      expect(queryClient.getQueryData<RawChat>(["chats", safeChatId])?.read_receipts).toEqual([
        { user_id: safeUserId, last_read_at: maxValidReadAt },
      ])
      const listAfterAccept = queryClient.getQueryData<RawChatsList>(["chats"])
      expect(getChatAt(listAfterAccept, 1)?.read_receipts).toEqual([
        { user_id: safeUserId, last_read_at: maxValidReadAt },
      ])

      queryClient.clear()
    })
  })

  describe("session isolation and query cache cleanup", () => {
    it("resets presenceMap and removes only chats queries on a direct authenticated user switch", async () => {
      const queryClient = createNoShareClient()
      const userBChats = deferred<RawChatsList>()
      let latest!: MessengerContextType
      const handleValue = (value: MessengerContextType) => {
        latest = value
      }

      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
      mocks.getChats.mockResolvedValueOnce({
        items: [
          {
            id: "c-a",
            participants: [{ id: "peer-a" }],
            unread_count: 1,
            presence: { "peer-a": { active: true, last_seen_at: null } },
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      queryClient.setQueryData(["profile"], { displayName: "Ada" })

      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <MessengerConsumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )

      await waitFor(() =>
        expect(latest.presenceMap["peer-a"]).toEqual({ active: true, last_seen_at: null })
      )
      expect(queryClient.getQueryData(["chats"])).toBeDefined()

      // Switch directly to user-b without signing out first
      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-b" } })
      mocks.getChats.mockReturnValueOnce(userBChats.promise)
      rerender(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <MessengerConsumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )

      expect(latest.presenceMap).toEqual({})
      expect(queryClient.getQueryData(["chats"])).toBeUndefined()
      expect(queryClient.getQueryData(["profile"])).toEqual({ displayName: "Ada" })

      await act(async () => {
        userBChats.resolve({ items: [], has_more: false, next_cursor: null })
      })
      queryClient.clear()
    })

    it("clears presence when transitioning from an authenticated session without a user id to a blank user id", () => {
      const queryClient = createNoShareClient()
      const pendingChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValue(pendingChats.promise)
      mocks.useAuth.mockReturnValue({ isAuth: true, user: undefined })

      let latest!: MessengerContextType
      const handleValue = (value: MessengerContextType) => {
        latest = value
      }

      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <MessengerConsumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )

      act(() => {
        invokePresenceRaw("peer-anon", true, null)
      })
      expect(latest.presenceMap["peer-anon"]).toEqual({ active: true, last_seen_at: null })

      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "" } })
      rerender(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <MessengerConsumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )

      expect(latest.presenceMap).toEqual({})
      queryClient.clear()
    })

    it("preserves a pre-existing chats cache entry when initially mounted signed out", () => {
      const queryClient = createNoShareClient()
      const preSeeded: RawChatsList = {
        items: [{ id: "c-pre", participants: [], unread_count: 2 }],
        has_more: false,
        next_cursor: null,
      }
      queryClient.setQueryData(["chats"], preSeeded)
      mocks.useAuth.mockReturnValue({ isAuth: false, user: null })

      render(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <span />
          </MessengerProvider>
        </QueryClientProvider>
      )

      expect(queryClient.getQueryData(["chats"])).toBe(preSeeded)
      queryClient.clear()
    })

    it("clears prior-session WS presence sequence tracking so a new session can hydrate cached presence", async () => {
      const queryClient = createNoShareClient()
      const userAChats = deferred<RawChatsList>()
      const userBChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValueOnce(userAChats.promise).mockReturnValueOnce(userBChats.promise)

      let latest!: MessengerContextType
      const handleValue = (value: MessengerContextType) => {
        latest = value
      }

      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <MessengerConsumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )

      // Record a WS presence sequence entry under user-a
      act(() => {
        invokePresenceRaw("shared-peer", true, "2026-08-01T10:00:00Z")
      })
      expect(latest.presenceMap["shared-peer"]).toEqual({
        active: true,
        last_seen_at: "2026-08-01T10:00:00Z",
      })

      // Switch to user-b while user-b's fetch is still pending (latestFetchStartSeqRef resets to 0)
      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-b" } })
      rerender(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <MessengerConsumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )
      expect(latest.presenceMap).toEqual({})

      // Seed cached chats for user-b before user-b's queryFn completes
      act(() => {
        queryClient.setQueryData(["chats"], {
          items: [
            {
              id: "c-b",
              participants: [{ id: "shared-peer" }],
              unread_count: 0,
              presence: {
                "shared-peer": { active: false, last_seen_at: "2026-08-01T09:00:00Z" },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() =>
        expect(latest.presenceMap["shared-peer"]).toEqual({
          active: false,
          last_seen_at: "2026-08-01T09:00:00Z",
        })
      )

      await act(async () => {
        userAChats.resolve({ items: [], has_more: false, next_cursor: null })
        userBChats.resolve({ items: [], has_more: false, next_cursor: null })
      })
      queryClient.clear()
    })
  })

  describe("LRU eviction, sequence precedence, and initial presence hydration", () => {
    it("updates presenceMap when only last_seen_at changes and evicts exactly one oldest entry on the 501st peer", () => {
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const { result } = renderHook(() => useMessenger(), { wrapper })

      act(() => {
        invokePresenceRaw("peer-time", true, "2026-08-01T10:00:00Z")
      })
      act(() => {
        invokePresenceRaw("peer-time", true, "2026-08-01T11:00:00Z")
      })
      expect(result.current.presenceMap["peer-time"]).toEqual({
        active: true,
        last_seen_at: "2026-08-01T11:00:00Z",
      })

      // Fill to 500 total entries (peer-time + 499 new users), then add 1 more (501st)
      act(() => {
        for (let i = 0; i < 499; i += 1) {
          invokePresenceRaw(`user-${i}`, true, null)
        }
        invokePresenceRaw("user-overflow", true, null)
      })

      expect(Object.keys(result.current.presenceMap)).toHaveLength(500)
      expect(result.current.presenceMap["peer-time"]).toBeUndefined()
      expect(result.current.presenceMap["user-0"]).toEqual({ active: true, last_seen_at: null })
      expect(result.current.presenceMap["user-overflow"]).toEqual({
        active: true,
        last_seen_at: null,
      })

      queryClient.clear()
    })

    it("keeps only the newest 500 peers after a long run of distinct presence events", () => {
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )
      const { result } = renderHook(() => useMessenger(), { wrapper })

      act(() => {
        for (let i = 0; i < 800; i += 1) {
          invokePresenceRaw(`bulk-${i}`, true, null)
        }
      })

      const peers = Object.keys(result.current.presenceMap)
      expect(peers).toHaveLength(500)
      expect(peers[0]).toBe("bulk-300")
      expect(peers.at(-1)).toBe("bulk-799")
      expect(result.current.presenceMap["bulk-299"]).toBeUndefined()

      queryClient.clear()
    })

    it("keeps all 500 WS sequence entries protected at the exact cap without evicting the oldest", async () => {
      const queryClient = createNoShareClient()
      const pendingChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValueOnce(pendingChats.promise)

      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const { result } = renderHook(() => useMessenger(), { wrapper })

      act(() => {
        for (let i = 0; i < 500; i += 1) {
          invokePresenceRaw(`cap-${i}`, true, "ws-live")
        }
      })

      await act(async () => {
        pendingChats.resolve({
          items: [
            {
              id: "c-cap",
              participants: [{ id: "cap-0" }],
              unread_count: 0,
              presence: {
                "cap-0": { active: false, last_seen_at: "http-stale" },
                "http-marker": { active: true, last_seen_at: "http-applied" },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() =>
        expect(result.current.presenceMap["http-marker"]).toEqual({
          active: true,
          last_seen_at: "http-applied",
        })
      )
      expect(result.current.presenceMap["cap-0"]).toEqual({
        active: true,
        last_seen_at: "ws-live",
      })
      queryClient.clear()
    })

    it("refreshes LRU recency in WS sequence tracking and evicts the true oldest sequence past 500 peers", async () => {
      const queryClient = createNoShareClient()
      const pendingChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValueOnce(pendingChats.promise)

      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const { result } = renderHook(() => useMessenger(), { wrapper })

      act(() => {
        for (let i = 0; i < 500; i += 1) {
          invokePresenceRaw(`lru-${i}`, true, "ws-initial")
        }
        // Touch lru-0 so lru-1 becomes the oldest tracked sequence entry
        invokePresenceRaw("lru-0", false, "ws-refreshed")
        // Adding the 501st peer evicts lru-1 from both presenceMap and wsPresenceSeqRef
        invokePresenceRaw("lru-500", true, "ws-newest")
      })

      expect(result.current.presenceMap["lru-1"]).toBeUndefined()

      await act(async () => {
        pendingChats.resolve({
          items: [
            {
              id: "c-lru",
              participants: [{ id: "lru-0" }, { id: "lru-1" }],
              unread_count: 0,
              presence: {
                "lru-0": { active: true, last_seen_at: "http-stale-0" },
                "lru-1": { active: false, last_seen_at: "http-hydrated-1" },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() =>
        expect(result.current.presenceMap["lru-1"]).toEqual({
          active: false,
          last_seen_at: "http-hydrated-1",
        })
      )
      // lru-0 was refreshed, so its WS entry survived eviction and must not be clobbered by stale HTTP
      expect(result.current.presenceMap["lru-0"]).toEqual({
        active: false,
        last_seen_at: "ws-refreshed",
      })

      queryClient.clear()
    })

    it("hydrates pre-seeded cache presence before any fetch finishes, preserves map reference on no-op updates, and skips callable items", async () => {
      const queryClient = createNoShareClient()
      const pendingChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValueOnce(pendingChats.promise)

      const callableChat = Object.assign(() => undefined, {
        id: "callable-chat",
        presence: { "callable-peer": { active: true, last_seen_at: null } },
      })

      queryClient.setQueryData(["chats"], {
        items: [
          callableChat,
          {
            id: "c-seeded",
            participants: [{ id: "seeded-peer" }],
            unread_count: 0,
            presence: { "seeded-peer": { active: true, last_seen_at: null } },
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const { result } = renderHook(() => useMessenger(), { wrapper })

      expect(result.current.presenceMap["seeded-peer"]).toEqual({
        active: true,
        last_seen_at: null,
      })
      expect(result.current.presenceMap["callable-peer"]).toBeUndefined()

      // Replacing chats with an array that yields zero presence updates must preserve presenceMap reference
      const mapBefore = result.current.presenceMap
      await act(async () => {
        pendingChats.resolve({
          items: [{ id: "c-empty-presence", participants: [], unread_count: 7, presence: {} }],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() => expect(result.current.unreadCount).toBe(7))
      expect(result.current.presenceMap).toBe(mapBefore)
      queryClient.clear()
    })
  })

  describe("chats cache synchronization on onPresenceUpdate", () => {
    it("updates only participating chats, tolerates null participant slots, skips callables, and preserves references on no-ops", () => {
      const pendingChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValue(pendingChats.promise)
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const callableChat = Object.assign(() => undefined, {
        id: "fn-chat",
        participants: [{ id: "peer-1" }],
        presence: {},
      })
      const multiChat: RawChat = {
        id: "c-multi",
        participants: [null, { id: "user-a" }, { id: "peer-1" }],
        unread_count: 0,
        presence: { "peer-1": { active: true, last_seen_at: "2026-08-01T10:00:00Z" } },
      }
      const emptyParticipantsChat: RawChat = {
        id: "c-empty",
        participants: [],
        unread_count: 0,
        presence: {},
      }
      const unrelatedChat: RawChat = {
        id: "c-unrelated",
        participants: [{ id: "other-peer" }],
        unread_count: 0,
        presence: {},
      }

      const initialList: RawChatsList = {
        items: [callableChat, multiChat, emptyParticipantsChat, unrelatedChat],
        has_more: false,
        next_cursor: null,
      }
      queryClient.setQueryData(["chats"], initialList)

      renderHook(() => useMessenger(), { wrapper })

      // Duplicate presence value -> cache reference must stay identical
      const beforeDuplicate = queryClient.getQueryData(["chats"])
      act(() => {
        invokePresenceRaw("peer-1", true, "2026-08-01T10:00:00Z")
      })
      expect(queryClient.getQueryData(["chats"])).toBe(beforeDuplicate)

      // Unmatched user -> cache reference must stay identical
      act(() => {
        invokePresenceRaw("unknown-peer", true, null)
      })
      expect(queryClient.getQueryData(["chats"])).toBe(beforeDuplicate)

      // Active flag changes with identical last_seen_at -> updates only multiChat
      act(() => {
        invokePresenceRaw("peer-1", false, "2026-08-01T10:00:00Z")
      })
      const afterActiveFlip = queryClient.getQueryData<RawChatsList>(["chats"])
      expect(typeof afterActiveFlip?.items[0]).toBe("function")
      expect(afterActiveFlip?.items[0]).toBe(callableChat)
      expect(getChatAt(afterActiveFlip, 1)?.presence?.["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-08-01T10:00:00Z",
      })
      expect(afterActiveFlip?.items[2]).toBe(emptyParticipantsChat)
      expect(afterActiveFlip?.items[3]).toBe(unrelatedChat)
      expect(emptyParticipantsChat.presence).toEqual({})
      expect(unrelatedChat.presence).toEqual({})

      // last_seen_at changes with identical active flag -> updates multiChat
      act(() => {
        invokePresenceRaw("peer-1", false, "2026-08-01T12:00:00Z")
      })
      const afterTimestampUpdate = queryClient.getQueryData<RawChatsList>(["chats"])
      expect(getChatAt(afterTimestampUpdate, 1)?.presence?.["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-08-01T12:00:00Z",
      })

      queryClient.clear()
    })
  })

  describe("connection refusal", () => {
    it("passes a refusal on when nothing else changed", () => {
      const socket = {
        isConnected: false,
        admittedRoom: null,
        sendTyping: vi.fn(),
        sendJoin: vi.fn(),
        sendLeave: vi.fn(),
        getTypingUsersForChat: vi.fn().mockReturnValue([]),
      }
      mocks.useChatWebSocket.mockReturnValue({ ...socket, tooManyTabs: false })
      mocks.getChats.mockReturnValue(deferred<RawChatsList>().promise)
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )
      const { result, rerender } = renderHook(() => useMessenger(), { wrapper })
      expect(result.current.tooManyTabs).toBe(false)

      mocks.useChatWebSocket.mockReturnValue({ ...socket, tooManyTabs: true })
      rerender()

      expect(result.current.tooManyTabs).toBe(true)
      queryClient.clear()
    })
  })

  describe("chats and detail cache synchronization on onRead", () => {
    it("ignores onRead while realtime is disabled", () => {
      vi.stubEnv("VITE_LHCI", "true")
      const queryClient = createNoShareClient()
      const detail: RawChat = {
        id: "c-lhci",
        participants: [],
        unread_count: 0,
        read_receipts: [],
      }
      const list: RawChatsList = {
        items: [detail],
        has_more: false,
        next_cursor: null,
      }
      queryClient.setQueryData(["chats", "c-lhci"], detail)
      queryClient.setQueryData(["chats"], list)

      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )
      renderHook(() => useMessenger(), { wrapper })

      act(() => {
        invokeReadRaw("c-lhci", "user-2", "2026-08-01T12:00:00Z")
      })

      expect(queryClient.getQueryData(["chats", "c-lhci"])).toBe(detail)
      expect(queryClient.getQueryData(["chats"])).toBe(list)
      queryClient.clear()
    })

    it("updates existing receipts in place without duplicates, tolerates null entries, skips non-objects, and keeps list ref when absent", () => {
      const pendingChats = deferred<RawChatsList>()
      mocks.getChats.mockReturnValue(pendingChats.promise)
      const queryClient = createNoShareClient()
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>{children}</MessengerProvider>
        </QueryClientProvider>
      )

      const callableChat = Object.assign(() => undefined, {
        id: "chat-fn",
        read_receipts: [],
      })
      const chatWithReceipts: RawChat = {
        id: "chat-1",
        participants: [],
        unread_count: 0,
        read_receipts: [
          null,
          { user_id: "user-2", last_read_at: "2026-08-01T09:00:00Z" },
          { user_id: "user-3", last_read_at: "2026-08-01T08:00:00Z" },
        ],
      }
      const emptyReceiptsChat: RawChat = {
        id: "chat-empty",
        participants: [],
        unread_count: 0,
        read_receipts: [],
      }

      queryClient.setQueryData(["chats", "chat-1"], chatWithReceipts)
      queryClient.setQueryData(["chats", "chat-empty"], emptyReceiptsChat)
      queryClient.setQueryData(["chats", "chat-primitive"], "not-an-object")
      queryClient.setQueryData(["chats"], {
        items: [callableChat, chatWithReceipts, emptyReceiptsChat],
        has_more: false,
        next_cursor: null,
      })

      renderHook(() => useMessenger(), { wrapper })

      // Updating an existing receipt preserves null slot and other users verbatim, with exact array length
      act(() => {
        invokeReadRaw("chat-1", "user-2", "2026-08-01T10:30:00Z")
      })

      const expectedReceipts = [
        null,
        { user_id: "user-2", last_read_at: "2026-08-01T10:30:00Z" },
        { user_id: "user-3", last_read_at: "2026-08-01T08:00:00Z" },
      ]
      expect(queryClient.getQueryData<RawChat>(["chats", "chat-1"])?.read_receipts).toEqual(
        expectedReceipts
      )
      const listAfterUpdate = queryClient.getQueryData<RawChatsList>(["chats"])
      expect(getChatAt(listAfterUpdate, 1)?.read_receipts).toEqual(expectedReceipts)

      // Appending to an empty read_receipts array works in both detail and list caches
      act(() => {
        invokeReadRaw("chat-empty", "user-2", "2026-08-01T10:35:00Z")
      })
      expect(queryClient.getQueryData<RawChat>(["chats", "chat-empty"])?.read_receipts).toEqual([
        { user_id: "user-2", last_read_at: "2026-08-01T10:35:00Z" },
      ])
      const listAfterAppend = queryClient.getQueryData<RawChatsList>(["chats"])
      expect(getChatAt(listAfterAppend, 2)?.read_receipts).toEqual([
        { user_id: "user-2", last_read_at: "2026-08-01T10:35:00Z" },
      ])

      // Primitive single-chat cache entry must remain untouched rather than being object-spread
      act(() => {
        invokeReadRaw("chat-primitive", "user-2", "2026-08-01T10:40:00Z")
      })
      expect(queryClient.getQueryData(["chats", "chat-primitive"])).toBe("not-an-object")

      // Absent chat and callable list entry must keep the exact chats list reference unchanged
      const listBeforeNoOp = queryClient.getQueryData(["chats"])
      act(() => {
        invokeReadRaw("chat-absent", "user-2", "2026-08-01T10:45:00Z")
        invokeReadRaw("chat-fn", "user-2", "2026-08-01T10:45:00Z")
      })
      expect(queryClient.getQueryData(["chats"])).toBe(listBeforeNoOp)
      const listAfterCallable = queryClient.getQueryData<RawChatsList>(["chats"])
      expect(typeof listAfterCallable?.items[0]).toBe("function")
      expect(listAfterCallable?.items[0]).toBe(callableChat)

      queryClient.clear()
    })

    it("removes nested per-chat query cache entries on sign-out and account switch", () => {
      const queryClient = createNoShareClient()
      queryClient.setQueryData(["chats"], {
        items: [{ id: "chat-secret", participants: [], unread_count: 2 }],
        has_more: false,
        next_cursor: null,
      })
      queryClient.setQueryData(["chats", "chat-secret"], {
        id: "chat-secret",
        participants: [],
        unread_count: 2,
      })
      queryClient.setQueryData(["chats", "chat-secret", "messages"], {
        pages: [{ items: [{ id: "m-secret", content: "private" }] }],
        pageParams: [undefined],
      })

      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
      const view = render(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <div />
          </MessengerProvider>
        </QueryClientProvider>
      )

      // Account switch must purge both the list and nested per-chat caches.
      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-b" } })
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <div />
          </MessengerProvider>
        </QueryClientProvider>
      )

      expect(queryClient.getQueryData(["chats"])).toBeUndefined()
      expect(queryClient.getQueryData(["chats", "chat-secret"])).toBeUndefined()
      expect(queryClient.getQueryData(["chats", "chat-secret", "messages"])).toBeUndefined()
      queryClient.clear()
    })
  })
})
