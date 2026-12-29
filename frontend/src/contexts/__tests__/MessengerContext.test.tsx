import { render, renderHook, waitFor, act } from "@testing-library/react"
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useEffect, type ReactNode } from "react"

/**
 * MessengerContext unit tests.
 *
 * Covers MessengerProvider behaviour + useMessenger hook contract.
 *
 * In-scope:
 *  - Throws helpful error when useMessenger used outside MessengerProvider.
 *  - unreadCount aggregates unread_count from all chats.
 *  - unreadCount falls back to 0 when no chats data.
 *  - presenceMap starts empty.
 *  - isConnected reflects WS connection state from useChatWebSocket.
 *  - getTypingUsersForChat / sendTyping delegate to
 *    useChatWebSocket and return their values.
 *
 * Mocking strategy:
 *  - useChatWebSocket mocked with predictable returns (no actual WS).
 *  - useAuth mocked with isAuth=true so chat query fires.
 *  - chatApi.getChats mocked with sample data.
 */

const mocks = vi.hoisted(() => ({
  useChatWebSocket: vi.fn(),
  useAuth: vi.fn(),
  chatApi: {
    getChats: vi.fn(),
  },
}))

vi.mock("@/hooks/useChatWebSocket", () => ({
  useChatWebSocket: mocks.useChatWebSocket,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: mocks.useAuth,
}))

vi.mock("@/api/chat", () => ({
  chatApi: mocks.chatApi,
}))

import { MessengerProvider, useMessenger } from "@/contexts/MessengerContext"

let currentQueryClient: QueryClient | null = null

const wrapper = ({ children }: { children: ReactNode }) => {
  currentQueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return (
    <QueryClientProvider client={currentQueryClient}>
      <MessengerProvider>{children}</MessengerProvider>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  mocks.useAuth.mockReturnValue({ isAuth: true, user: undefined })
  mocks.useChatWebSocket.mockReturnValue({
    isConnected: true,
    sendTyping: vi.fn(),
    sendJoin: vi.fn(),
    sendLeave: vi.fn(),
    getTypingUsersForChat: vi.fn().mockReturnValue([]),
  })
  mocks.chatApi.getChats.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("MessengerContext", () => {
  describe("useMessenger hook", () => {
    it("throws when used outside MessengerProvider", () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

      expect(() => {
        renderHook(() => useMessenger(), {
          wrapper: ({ children }) => {
            const queryClient = new QueryClient()
            return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
          },
        })
      }).toThrow(/useMessenger must be used within MessengerProvider/)

      errorSpy.mockRestore()
    })

    it("returns expected shape inside MessengerProvider", () => {
      const { result } = renderHook(() => useMessenger(), { wrapper })

      expect(result.current).toMatchObject({
        unreadCount: expect.any(Number),
        presenceMap: expect.any(Object),
        isConnected: expect.any(Boolean),
        sendTyping: expect.any(Function),
        sendJoin: expect.any(Function),
        sendLeave: expect.any(Function),
        getTypingUsersForChat: expect.any(Function),
      })
    })

    it("does not expose admittedRoom on the messenger context value", () => {
      const { result } = renderHook(() => useMessenger(), { wrapper })
      expect("admittedRoom" in result.current).toBe(false)
    })
  })

  describe("unreadCount aggregation", () => {
    it("defaults to 0 when chats data is empty", async () => {
      const { result } = renderHook(() => useMessenger(), { wrapper })

      await waitFor(() => {
        expect(result.current.unreadCount).toBe(0)
      })
    })

    it("sums unread_count across all chats", async () => {
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          { id: "1", participants: [], unread_count: 3, presence: {} },
          { id: "2", participants: [], unread_count: 7, presence: {} },
          { id: "3", participants: [], unread_count: 0, presence: {} },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })

      await waitFor(() => {
        expect(result.current.unreadCount).toBe(10)
      })
    })

    it("handles missing unread_count gracefully", async () => {
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          { id: "1", participants: [], unread_count: 5, presence: {} },
          { id: "2", participants: [], presence: {} },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })

      await waitFor(() => {
        expect(result.current.unreadCount).toBe(5)
      })
    })

    it("fails closed when a truthy chat items payload is not an array", async () => {
      const malformedResponse = {
        items: {},
        has_more: false,
        next_cursor: null,
      }
      mocks.chatApi.getChats.mockResolvedValue(malformedResponse)

      const { result } = renderHook(() => useMessenger(), { wrapper })

      await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1))
      await waitFor(() =>
        expect(currentQueryClient!.getQueryData(["chats"])).toEqual(malformedResponse)
      )
      await waitFor(() => expect(result.current.unreadCount).toBe(0))
      expect(result.current.presenceMap).toEqual({})
    })
  })

  describe("isAuth gating", () => {
    it("does NOT fire useChatWebSocket connect when isAuth=false", () => {
      mocks.useAuth.mockReturnValue({ isAuth: false })

      renderHook(() => useMessenger(), { wrapper })

      // useChatWebSocket should be called with enabled: false
      expect(mocks.useChatWebSocket).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false })
      )
    })

    it("fires useChatWebSocket connect when isAuth=true", () => {
      mocks.useAuth.mockReturnValue({ isAuth: true })

      renderHook(() => useMessenger(), { wrapper })

      expect(mocks.useChatWebSocket).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true })
      )
    })

    it("keeps the messenger context mounted but defers realtime bootstrap during LHCI", async () => {
      vi.stubEnv("VITE_LHCI", "true")
      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "current-user" } })

      const { result } = renderHook(() => useMessenger(), { wrapper })

      expect(mocks.useChatWebSocket).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false, currentUserId: "current-user" })
      )
      await waitFor(() => expect(mocks.chatApi.getChats).not.toHaveBeenCalled())
      expect(result.current).toMatchObject({
        unreadCount: 0,
        presenceMap: {},
        isConnected: true,
        sendTyping: expect.any(Function),
        sendJoin: expect.any(Function),
        sendLeave: expect.any(Function),
        getTypingUsersForChat: expect.any(Function),
      })
    })

    it("allows URL-state chat E2E to opt realtime bootstrap back in", async () => {
      vi.stubEnv("VITE_LHCI", "true")
      vi.stubEnv("VITE_LHCI_ENABLE_MESSENGER", "true")
      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "current-user" } })

      renderHook(() => useMessenger(), { wrapper })

      expect(mocks.useChatWebSocket).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true, currentUserId: "current-user" })
      )
      await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalledOnce())
    })
  })

  describe("delegation to useChatWebSocket", () => {
    it("isConnected reflects useChatWebSocket return value", () => {
      mocks.useChatWebSocket.mockReturnValue({
        isConnected: false,
        sendTyping: vi.fn(),
        sendJoin: vi.fn(),
        sendLeave: vi.fn(),
        getTypingUsersForChat: vi.fn(() => []),
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })
      expect(result.current.isConnected).toBe(false)
    })

    it("passes on that the server turned this tab away", () => {
      mocks.useChatWebSocket.mockReturnValue({
        isConnected: false,
        tooManyTabs: true,
        sendTyping: vi.fn(),
        sendJoin: vi.fn(),
        sendLeave: vi.fn(),
        getTypingUsersForChat: vi.fn().mockReturnValue([]),
      })
      const { result } = renderHook(() => useMessenger(), { wrapper })
      expect(result.current.tooManyTabs).toBe(true)
    })

    it("sendTyping passes through to useChatWebSocket's sendTyping", () => {
      const sendTypingSpy = vi.fn()
      mocks.useChatWebSocket.mockReturnValue({
        isConnected: true,
        sendTyping: sendTypingSpy,
        sendJoin: vi.fn(),
        sendLeave: vi.fn(),
        getTypingUsersForChat: vi.fn(() => []),
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })
      result.current.sendTyping("chat-1")
      expect(sendTypingSpy).toHaveBeenCalledWith("chat-1")
    })

    it("getTypingUsersForChat returns useChatWebSocket result", () => {
      const typing = [{ userId: "u1", userName: "Alice" }]
      mocks.useChatWebSocket.mockReturnValue({
        isConnected: true,
        sendTyping: vi.fn(),
        sendJoin: vi.fn(),
        sendLeave: vi.fn(),
        getTypingUsersForChat: vi.fn(() => typing),
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })
      expect(result.current.getTypingUsersForChat("chat-1")).toEqual(typing)
    })

    it("delegates room lifecycle actions", () => {
      const sendJoin = vi.fn()
      const sendLeave = vi.fn()
      mocks.useChatWebSocket.mockReturnValue({
        isConnected: true,
        sendTyping: vi.fn(),
        sendJoin,
        sendLeave,
        getTypingUsersForChat: vi.fn(() => []),
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })
      result.current.sendJoin("chat-1")
      result.current.sendLeave("chat-1")

      expect(sendJoin).toHaveBeenCalledWith("chat-1")
      expect(sendLeave).toHaveBeenCalledWith("chat-1")
    })

    it("passes the authenticated user id to the websocket self-echo guard", () => {
      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "current-user" } })

      renderHook(() => useMessenger(), { wrapper })

      expect(mocks.useChatWebSocket).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true, currentUserId: "current-user" })
      )
    })
  })

  describe("onPresenceUpdate validation (MessengerContext.tsx:33-47)", () => {
    it("calls useChatWebSocket with an onPresenceUpdate validator callback", () => {
      renderHook(() => useMessenger(), { wrapper })

      const callArgs = mocks.useChatWebSocket.mock.calls[0]![0]
      expect(callArgs.onPresenceUpdate).toBeInstanceOf(Function)
    })

    it("rejects malformed payloads and syncs valid presence to context and chat cache", async () => {
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "peer" }],
            unread_count: 0,
          },
          {
            id: "chat-2",
            participants: [{ id: "other" }],
            unread_count: 0,
            presence: JSON.parse(
              '{"__proto__":{"active":true,"last_seen_at":null},"constructor":{"active":true,"last_seen_at":null},"prototype":{"active":true,"last_seen_at":null},"existing":{"active":false,"last_seen_at":null}}'
            ),
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessenger(), { wrapper })
      await waitFor(() =>
        expect(result.current.presenceMap.existing).toEqual({ active: false, last_seen_at: null })
      )
      expect(typeof result.current.presenceMap["toString"]).toBe("undefined")

      const callArgs = mocks.useChatWebSocket.mock.calls[0]![0]
      const onPresenceUpdate = callArgs.onPresenceUpdate as (
        userId: unknown,
        active: unknown,
        lastSeen: unknown
      ) => void

      act(() => {
        onPresenceUpdate("", true, null)
        onPresenceUpdate("__proto__", true, null)
        onPresenceUpdate("constructor", true, null)
        onPresenceUpdate("prototype", true, null)
        onPresenceUpdate("toString", true, null)
        onPresenceUpdate("valueOf", true, null)
        onPresenceUpdate("u".repeat(40), true, null)
        onPresenceUpdate("peer", "yes", null)
        onPresenceUpdate("peer", true, 42)
        onPresenceUpdate("peer", true, "x".repeat(50))
      })
      expect(result.current.presenceMap.peer).toBeUndefined()
      expect(typeof result.current.presenceMap["toString"]).toBe("undefined")
      expect(Object.prototype.hasOwnProperty.call(result.current.presenceMap, "constructor")).toBe(
        false
      )
      expect(Object.prototype.hasOwnProperty.call(result.current.presenceMap, "prototype")).toBe(
        false
      )

      act(() => {
        onPresenceUpdate("peer", true, "2026-07-31T10:00:00Z")
        onPresenceUpdate("other", true, null)
      })

      await waitFor(() =>
        expect(result.current.presenceMap.peer).toEqual({
          active: true,
          last_seen_at: "2026-07-31T10:00:00Z",
        })
      )
      const cached = currentQueryClient!.getQueryData<any>(["chats"])
      expect(cached.items[0].presence.peer).toEqual({
        active: true,
        last_seen_at: "2026-07-31T10:00:00Z",
      })
      expect(cached.items[1].presence.existing).toEqual({ active: false, last_seen_at: null })
      expect(cached.items[1].presence.other).toEqual({ active: true, last_seen_at: null })

      currentQueryClient!.removeQueries({ queryKey: ["chats"] })
      act(() => {
        onPresenceUpdate("peer-2", false, null)
      })
      await waitFor(() =>
        expect(result.current.presenceMap["peer-2"]).toEqual({
          active: false,
          last_seen_at: null,
        })
      )
    })

    it("keeps presenceMap and chat cache references unchanged for identical duplicate presence events", async () => {
      const chatPayload = {
        items: [
          {
            id: "chat-dup",
            participants: [{ id: "peer-dup" }],
            unread_count: 0,
            presence: { "peer-dup": { active: true, last_seen_at: "2026-12-08T10:00:00Z" } },
          },
        ],
        has_more: false,
        next_cursor: null,
      }
      mocks.chatApi.getChats.mockResolvedValue(chatPayload)

      const { result } = renderHook(() => useMessenger(), { wrapper })
      await waitFor(() =>
        expect(result.current.presenceMap["peer-dup"]).toEqual({
          active: true,
          last_seen_at: "2026-12-08T10:00:00Z",
        })
      )

      const onPresenceUpdate = mocks.useChatWebSocket.mock.calls[0]![0].onPresenceUpdate as (
        userId: string,
        active: boolean,
        lastSeen: string | null
      ) => void

      const presenceBefore = result.current.presenceMap
      const chatsBefore = currentQueryClient!.getQueryData(["chats"])

      act(() => {
        onPresenceUpdate("peer-dup", true, "2026-12-08T10:00:00Z")
      })

      expect(result.current.presenceMap).toBe(presenceBefore)
      expect(currentQueryClient!.getQueryData(["chats"])).toBe(chatsBefore)
    })

    it("evicts the least-recently-updated entries when presence exceeds 500 users", () => {
      const { result } = renderHook(() => useMessenger(), { wrapper })
      const onPresenceUpdate = mocks.useChatWebSocket.mock.calls[0]![0].onPresenceUpdate as (
        userId: string,
        active: boolean,
        lastSeen: string | null
      ) => void

      act(() => {
        for (let i = 0; i < 500; i += 1) {
          onPresenceUpdate(`user-${i}`, true, null)
        }
        // Refresh user-0 so user-1 becomes the oldest entry to be evicted next.
        onPresenceUpdate("user-0", false, null)
        onPresenceUpdate("user-500", true, null)
        onPresenceUpdate("user-501", true, null)
      })

      expect(Object.keys(result.current.presenceMap)).toHaveLength(500)
      expect(result.current.presenceMap["user-0"]).toEqual({ active: false, last_seen_at: null })
      expect(result.current.presenceMap["user-1"]).toBeUndefined()
      expect(result.current.presenceMap["user-2"]).toBeUndefined()
      expect(result.current.presenceMap["user-500"]).toEqual({ active: true, last_seen_at: null })
      expect(result.current.presenceMap["user-501"]).toEqual({ active: true, last_seen_at: null })
    })

    it("shows the state at load, follows a live frame and trusts the refetch after a reconnect", async () => {
      const chats = (active: boolean, lastSeen: string) => ({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "peer" }],
            unread_count: 0,
            presence: { peer: { active, last_seen_at: lastSeen } },
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getChats.mockResolvedValue(chats(false, "2026-12-27T08:00:00Z"))
      const { result } = renderHook(() => useMessenger(), { wrapper })
      await waitFor(() =>
        expect(result.current.presenceMap.peer).toEqual({
          active: false,
          last_seen_at: "2026-12-27T08:00:00Z",
        })
      )
      const onPresenceUpdate = mocks.useChatWebSocket.mock.calls[0]![0].onPresenceUpdate as (
        userId: string,
        active: boolean,
        lastSeen: string | null
      ) => void

      act(() => onPresenceUpdate("peer", true, "2026-12-27T09:00:00+00:00"))
      await waitFor(() => expect(result.current.presenceMap.peer?.active).toBe(true))

      // The person leaves while this socket is down, so no frame arrives. On
      // reconnect the socket hook invalidates the chats.
      mocks.chatApi.getChats.mockResolvedValue(chats(false, "2026-12-27T09:30:00Z"))
      await act(() => currentQueryClient!.invalidateQueries({ queryKey: ["chats"] }))

      await waitFor(() =>
        expect(result.current.presenceMap.peer).toEqual({
          active: false,
          last_seen_at: "2026-12-27T09:30:00Z",
        })
      )
    })
  })

  describe("onRead cache updates", () => {
    it("correctly updates read_receipts in both single chat and chats list caches", async () => {
      renderHook(() => useMessenger(), { wrapper })
      const queryClient = currentQueryClient!

      const chatId = "chat-1"
      const userId = "user-2"
      const readAt = "2026-07-13T19:57:00Z"

      // Initialize caches
      const initialChat = {
        id: chatId,
        participants: [],
        unread_count: 0,
        created_at: "",
        updated_at: "",
        read_receipts: [{ user_id: "user-3", last_read_at: "2026-07-13T19:00:00Z" }],
      }
      queryClient.setQueryData(["chats", chatId], initialChat)

      const initialChatsList = {
        items: [initialChat],
        has_more: false,
        next_cursor: null,
      }
      queryClient.setQueryData(["chats"], initialChatsList)

      const callArgs = mocks.useChatWebSocket.mock.calls[0]![0]
      expect(callArgs.onRead).toBeInstanceOf(Function)

      // Trigger read receipt update
      act(() => {
        callArgs.onRead(chatId, userId, readAt)
      })

      // Verify single chat cache update
      const updatedChat = queryClient.getQueryData<any>(["chats", chatId])
      expect(updatedChat).toBeDefined()
      expect(updatedChat.read_receipts).toContainEqual({ user_id: userId, last_read_at: readAt })
      expect(updatedChat.read_receipts).toContainEqual({
        user_id: "user-3",
        last_read_at: "2026-07-13T19:00:00Z",
      })

      // Verify chats list cache update
      const updatedList = queryClient.getQueryData<any>(["chats"])
      expect(updatedList).toBeDefined()
      expect(updatedList.items[0].read_receipts).toContainEqual({
        user_id: userId,
        last_read_at: readAt,
      })
    })

    it("updates existing receipts, preserves unrelated chats, and ignores blank read times", () => {
      renderHook(() => useMessenger(), { wrapper })
      const queryClient = currentQueryClient!
      const callArgs = mocks.useChatWebSocket.mock.calls[0]![0]

      const existingReceipt = { user_id: "user-2", last_read_at: "2026-07-13T18:00:00Z" }
      const initialChat = {
        id: "chat-1",
        participants: [],
        unread_count: 0,
        read_receipts: [
          existingReceipt,
          { user_id: "user-3", last_read_at: "2026-07-13T17:00:00Z" },
        ],
      }
      const unrelatedChat = { id: "chat-2", participants: [], unread_count: 0 }
      const chatWithoutReceipts = { id: "chat-3", participants: [], unread_count: 0 }
      queryClient.setQueryData(["chats", "chat-1"], initialChat)
      queryClient.setQueryData(["chats", "chat-3"], chatWithoutReceipts)
      queryClient.setQueryData(["chats"], {
        items: [initialChat, unrelatedChat, chatWithoutReceipts],
        has_more: false,
        next_cursor: null,
      })

      act(() => {
        callArgs.onRead("chat-1", "user-2", "2026-07-13T19:00:00Z")
      })

      expect(queryClient.getQueryData<any>(["chats", "chat-1"]).read_receipts).toContainEqual({
        user_id: "user-2",
        last_read_at: "2026-07-13T19:00:00Z",
      })
      expect(queryClient.getQueryData<any>(["chats"]).items[1]).toEqual(unrelatedChat)

      act(() => {
        callArgs.onRead("chat-3", "user-2", "2026-07-13T19:00:00Z")
      })
      expect(queryClient.getQueryData<any>(["chats", "chat-3"]).read_receipts).toEqual([
        { user_id: "user-2", last_read_at: "2026-07-13T19:00:00Z" },
      ])

      act(() => {
        callArgs.onRead("chat-1", "user-2", "")
      })
      expect(queryClient.getQueryData<any>(["chats", "chat-1"]).read_receipts).toContainEqual({
        user_id: "user-2",
        last_read_at: "2026-07-13T19:00:00Z",
      })

      act(() => {
        callArgs.onRead("chat-without-cache", "user-2", "2026-07-13T19:00:00Z")
      })

      queryClient.removeQueries({ queryKey: ["chats"] })
      act(() => {
        callArgs.onRead("chat-without-cache", "user-2", "2026-07-13T20:00:00Z")
      })
    })

    it("keeps read_receipts monotonic for older, equal, newer, and unparseable timestamps", () => {
      renderHook(() => useMessenger(), { wrapper })
      const queryClient = currentQueryClient!
      const callArgs = mocks.useChatWebSocket.mock.calls[0]![0]
      const onRead = callArgs.onRead as (chatId: string, userId: string, readAt: string) => void

      const seedReceipt = (lastReadAt: string) => {
        const chat = {
          id: "chat-1",
          participants: [],
          unread_count: 0,
          read_receipts: [{ user_id: "user-2", last_read_at: lastReadAt }],
        }
        const list = {
          items: [chat],
          has_more: false,
          next_cursor: null,
        }
        queryClient.setQueryData(["chats", "chat-1"], chat)
        queryClient.setQueryData(["chats"], list)
        return {
          chatBefore: queryClient.getQueryData(["chats", "chat-1"]),
          listBefore: queryClient.getQueryData(["chats"]),
        }
      }

      const readReceipt = (key: readonly unknown[]) => {
        const data = queryClient.getQueryData<{
          read_receipts?: Array<{ user_id: string; last_read_at: string }>
          items?: Array<{ read_receipts?: Array<{ user_id: string; last_read_at: string }> }>
        }>(key)
        const receipts = data?.read_receipts ?? data?.items?.[0]?.read_receipts ?? []
        return receipts.find((receipt) => receipt.user_id === "user-2")?.last_read_at
      }

      const olderSeed = seedReceipt("2026-01-02T12:00:00Z")
      act(() => {
        onRead("chat-1", "user-2", "2026-01-02T11:00:00Z")
      })
      expect(queryClient.getQueryData(["chats", "chat-1"])).toBe(olderSeed.chatBefore)
      expect(queryClient.getQueryData(["chats"])).toBe(olderSeed.listBefore)
      expect(readReceipt(["chats", "chat-1"])).toBe("2026-01-02T12:00:00Z")
      expect(readReceipt(["chats"])).toBe("2026-01-02T12:00:00Z")

      const equalSeed = seedReceipt("2026-01-02T12:00:00Z")
      act(() => {
        onRead("chat-1", "user-2", "2026-01-02T12:00:00Z")
      })
      expect(queryClient.getQueryData(["chats", "chat-1"])).toBe(equalSeed.chatBefore)
      expect(queryClient.getQueryData(["chats"])).toBe(equalSeed.listBefore)
      expect(readReceipt(["chats", "chat-1"])).toBe("2026-01-02T12:00:00Z")
      expect(readReceipt(["chats"])).toBe("2026-01-02T12:00:00Z")

      seedReceipt("2026-01-02T12:00:00Z")
      act(() => {
        onRead("chat-1", "user-2", "2026-01-02T13:00:00Z")
      })
      expect(readReceipt(["chats", "chat-1"])).toBe("2026-01-02T13:00:00Z")
      expect(readReceipt(["chats"])).toBe("2026-01-02T13:00:00Z")

      seedReceipt("old")
      act(() => {
        onRead("chat-1", "user-2", "2026-01-01T12:00:00Z")
      })
      expect(readReceipt(["chats", "chat-1"])).toBe("2026-01-01T12:00:00Z")
      expect(readReceipt(["chats"])).toBe("2026-01-01T12:00:00Z")

      const invalidFromValidSeed = seedReceipt("2026-01-02T12:00:00Z")
      act(() => {
        onRead("chat-1", "user-2", "invalid-timestamp")
      })
      expect(queryClient.getQueryData(["chats", "chat-1"])).toBe(invalidFromValidSeed.chatBefore)
      expect(queryClient.getQueryData(["chats"])).toBe(invalidFromValidSeed.listBefore)
      expect(readReceipt(["chats", "chat-1"])).toBe("2026-01-02T12:00:00Z")
      expect(readReceipt(["chats"])).toBe("2026-01-02T12:00:00Z")

      const invalidFromInvalidSeed = seedReceipt("old")
      act(() => {
        onRead("chat-1", "user-2", "invalid-timestamp")
      })
      expect(queryClient.getQueryData(["chats", "chat-1"])).toBe(invalidFromInvalidSeed.chatBefore)
      expect(queryClient.getQueryData(["chats"])).toBe(invalidFromInvalidSeed.listBefore)
      expect(readReceipt(["chats", "chat-1"])).toBe("old")
      expect(readReceipt(["chats"])).toBe("old")
    })

    it("ignores unparseable read timestamps when no receipt exists yet", () => {
      renderHook(() => useMessenger(), { wrapper })
      const queryClient = currentQueryClient!
      const callArgs = mocks.useChatWebSocket.mock.calls[0]![0]
      const onRead = callArgs.onRead as (chatId: string, userId: string, readAt: string) => void

      const chat = {
        id: "chat-1",
        participants: [],
        unread_count: 0,
        read_receipts: [],
      }
      const list = {
        items: [chat],
        has_more: false,
        next_cursor: null,
      }
      queryClient.setQueryData(["chats", "chat-1"], chat)
      queryClient.setQueryData(["chats"], list)
      const chatBefore = queryClient.getQueryData(["chats", "chat-1"])
      const listBefore = queryClient.getQueryData(["chats"])

      act(() => {
        onRead("chat-1", "user-2", "invalid-timestamp")
      })

      expect(queryClient.getQueryData(["chats", "chat-1"])).toBe(chatBefore)
      expect(queryClient.getQueryData(["chats"])).toBe(listBefore)
      expect(
        queryClient.getQueryData<{ read_receipts: unknown[] }>(["chats", "chat-1"])?.read_receipts
      ).toEqual([])
      expect(
        queryClient.getQueryData<{ items: Array<{ read_receipts: unknown[] }> }>(["chats"])
          ?.items[0]?.read_receipts
      ).toEqual([])
    })

    it("clears presenceMap on logout and user switch, and ignores stale callbacks", async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
      let latest!: ReturnType<typeof useMessenger>
      const handleValue = (value: ReturnType<typeof useMessenger>) => {
        latest = value
      }
      const Consumer = ({ onValue }: { onValue: (v: ReturnType<typeof useMessenger>) => void }) => {
        const value = useMessenger()
        useEffect(() => {
          onValue(value)
        }, [onValue, value])
        return null
      }

      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "c1",
            participants: [{ id: "peer-1" }],
            unread_count: 0,
            presence: { "peer-1": { active: true, last_seen_at: null } },
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { rerender } = render(
        <QueryClientProvider client={qc}>
          <MessengerProvider>
            <Consumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )
      await waitFor(() =>
        expect(latest?.presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })
      )

      const latestCall = mocks.useChatWebSocket.mock.calls.at(-1)![0]
      mocks.useAuth.mockReturnValue({ isAuth: false, user: null })
      rerender(
        <QueryClientProvider client={qc}>
          <MessengerProvider>
            <Consumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )

      await waitFor(() => expect(latest.presenceMap).toEqual({}))
      act(() => {
        latestCall.onPresenceUpdate("peer-1", true, null)
        latestCall.onRead("c1", "peer-1", "2026-12-07T12:00:00Z")
      })
      expect(latest.presenceMap).toEqual({})

      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-b" } })
      mocks.chatApi.getChats.mockResolvedValueOnce({
        items: [],
        has_more: false,
        next_cursor: null,
      })
      rerender(
        <QueryClientProvider client={qc}>
          <MessengerProvider>
            <Consumer onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )
      await waitFor(() => expect(latest.presenceMap).toEqual({}))
    })

    it("guards malformed caches, invalid chat.presence/onRead payloads, and stale HTTP presence overwrites", async () => {
      let resolveChats!: (value: unknown) => void
      mocks.chatApi.getChats.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveChats = resolve
          })
      )
      mocks.useAuth.mockReturnValue({ isAuth: true, user: { id: "user-a" } })

      const { result } = renderHook(() => useMessenger(), { wrapper })
      const callArgs = mocks.useChatWebSocket.mock.calls[0]![0]

      act(() => {
        callArgs.onPresenceUpdate("peer-1", true, "2026-12-07T12:00:00Z")
      })
      expect(result.current.presenceMap["peer-1"]).toEqual({
        active: true,
        last_seen_at: "2026-12-07T12:00:00Z",
      })

      await act(async () => {
        resolveChats({
          items: [
            null,
            {
              id: "c1",
              participants: [{ id: "peer-1" }],
              unread_count: 0,
              presence: {
                "peer-1": { active: false, last_seen_at: "2026-12-07T11:00:00Z" },
                validNew: { active: true, last_seen_at: null },
                badStatus: { active: "nope", last_seen_at: null },
                badTimestamp: { active: true, last_seen_at: 123 },
                toString: { active: true, last_seen_at: null },
              },
            },
            {
              id: "c2",
              participants: null,
              unread_count: 0,
              presence: ["not-an-object"],
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() =>
        expect(result.current.presenceMap.validNew).toEqual({ active: true, last_seen_at: null })
      )

      // Newer WS presence must not be clobbered by older in-flight HTTP response
      expect(result.current.presenceMap["peer-1"]).toEqual({
        active: true,
        last_seen_at: "2026-12-07T12:00:00Z",
      })
      expect(result.current.presenceMap.badStatus).toBeUndefined()
      expect(result.current.presenceMap.badTimestamp).toBeUndefined()

      // Malformed cache shape must not throw on WS updates
      currentQueryClient!.setQueryData(["chats"], {
        items: {},
        has_more: false,
        next_cursor: null,
      })
      expect(() => {
        act(() => {
          callArgs.onPresenceUpdate("peer-1", false, null)
          callArgs.onRead("c1", "peer-1", "2026-12-07T12:05:00Z")
        })
      }).not.toThrow()

      // Malformed chat item inside array must not throw
      currentQueryClient!.setQueryData(["chats"], {
        items: [null, { id: "c2", participants: "not-array", presence: [] }],
        has_more: false,
        next_cursor: null,
      })
      currentQueryClient!.setQueryData(["chats", "c2"], "not-an-object")
      expect(() => {
        act(() => {
          callArgs.onPresenceUpdate("peer-2", true, null)
          callArgs.onRead("c2", "peer-2", "2026-12-07T12:05:00Z")
          callArgs.onRead("__proto__", "peer-2", "2026-12-07T12:05:00Z")
          callArgs.onRead("c2", "toString", "2026-12-07T12:05:00Z")
          callArgs.onRead("c2", "peer-2", 42)
        })
      }).not.toThrow()

      // Non-participating valid chat + valid chat without presence object
      currentQueryClient!.setQueryData(["chats"], {
        items: [
          { id: "c3", participants: [{ id: "other" }] },
          { id: "c4", participants: [{ id: "peer-3" }], presence: "invalid" },
        ],
        has_more: false,
        next_cursor: null,
      })
      act(() => {
        callArgs.onPresenceUpdate("peer-3", true, null)
      })
      expect(currentQueryClient!.getQueryData<any>(["chats"]).items[1].presence["peer-3"]).toEqual({
        active: true,
        last_seen_at: null,
      })
    })
  })

  describe("presence refresh", () => {
    afterEach(() => {
      focusManager.setFocused(undefined)
      vi.useRealTimers()
    })

    it("rereads the chat list every minute, and not in a hidden tab", async () => {
      vi.useFakeTimers()
      renderHook(() => useMessenger(), { wrapper })
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(1)

      await act(() => vi.advanceTimersByTimeAsync(60_000))
      expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(2)

      focusManager.setFocused(false)
      await act(() => vi.advanceTimersByTimeAsync(180_000))
      expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(2)
    })

    it("runs one timer, stops it while the tab is hidden and on sign-out", async () => {
      vi.useFakeTimers()
      const started = vi.spyOn(window, "setInterval")
      const stopped = vi.spyOn(window, "clearInterval")
      const running = () => {
        const ids = started.mock.results
          .filter((_, call) => started.mock.calls[call]?.[1] === 60_000)
          .map((result) => result.value)
        const cleared = stopped.mock.calls.map(([id]) => id)
        return ids.filter((id) => !cleared.includes(id)).length
      }
      const { rerender } = renderHook(() => useMessenger(), { wrapper })
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(running()).toBe(1)

      // A second report of the same visibility starts no second timer.
      act(() => focusManager.onFocus())
      expect(running()).toBe(1)

      act(() => focusManager.setFocused(false))
      expect(running()).toBe(0)

      act(() => focusManager.setFocused(true))
      expect(running()).toBe(1)

      mocks.useAuth.mockReturnValue({ isAuth: false, user: null })
      rerender()
      expect(running()).toBe(0)

      // Signed out, a visibility change must not start it again.
      act(() => focusManager.setFocused(false))
      act(() => focusManager.setFocused(true))
      expect(running()).toBe(0)
    })

    it("keeps rereading while live events write the chat list", async () => {
      vi.useFakeTimers()
      let presence: ((id: string, active: boolean, at: string | null) => void) | undefined
      mocks.useChatWebSocket.mockImplementation(
        (options: { onPresenceUpdate: typeof presence }) => {
          presence = options.onPresenceUpdate
          return { isConnected: true, getTypingUsersForChat: vi.fn().mockReturnValue([]) }
        }
      )
      renderHook(() => useMessenger(), { wrapper })
      await act(() => vi.advanceTimersByTimeAsync(0))

      // An event every 45 seconds: the list is still read at 60 and 120 seconds.
      for (const active of [true, false, true]) {
        await act(() => vi.advanceTimersByTimeAsync(45_000))
        act(() => presence?.("somebody", active, null))
      }
      expect(mocks.chatApi.getChats).toHaveBeenCalledTimes(3)
    })
  })
})
