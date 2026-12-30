import { renderHook, act, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { renderToString } from "react-dom/server"
import { server } from "../mocks/server"
import { http, HttpResponse } from "msw"

import {
  useChatWebSocket,
  WebSocketProvider,
  applyReadFrame,
  applyMessageEditedFrame,
  applyMessageDeletedFrame,
  applyReactionChangedFrame,
  calculateReconnectDelay,
} from "@/hooks/useChatWebSocket"
import { NOTIFICATIONS_QUERY_KEY } from "@/hooks/useNotifications"
import {
  chatApi,
  type Chat,
  type ChatsListResponse,
  type Message,
  type MessagesListResponse,
} from "@/api/chat"
import api from "@/api/client"
import * as wsMessageSchema from "@/api/schemas/wsMessage"
import { getStrictConsoleDiagnostics, withExpectedConsole } from "../strictConsole"

// Fixed valid-format UUIDs for frame fixtures (parseWsMessage validates v.uuid()).
const USER_A = "11111111-1111-4111-8111-111111111111"
const USER_B = "22222222-2222-4222-8222-222222222222"
const CHAT_ID = "33333333-3333-4333-8333-333333333333"
const MSG_ID = "44444444-4444-4444-8444-444444444444"
const OTHER_CHAT_ID = "77777777-7777-4777-8777-777777777777"
const OTHER_MSG_ID = "88888888-8888-4888-8888-888888888888"

function makeMessage(over: Partial<Message> = {}): Message {
  return {
    id: MSG_ID,
    chat_id: CHAT_ID,
    sender_id: USER_A,
    content: "hello",
    created_at: "2026-01-15T10:00:00.000Z",
    read_status: false,
    read_at: null,
    attachments: [],
    reactions: [],
    ...over,
  } as Message
}

function makeList(items: Message[]): MessagesListResponse {
  return { items, has_more: false } as MessagesListResponse
}

function makeChat(over: Partial<Chat> = {}): Chat {
  return {
    id: CHAT_ID,
    participants: [],
    unread_count: 0,
    created_at: "2026-01-15T09:00:00.000Z",
    updated_at: "2026-01-15T10:00:00.000Z",
    ...over,
  } as Chat
}

type ChatHookOptions = Parameters<typeof useChatWebSocket>[0]

async function mountAndOpen(opts: ChatHookOptions, queryClient = new QueryClient()) {
  const rendered = renderHook(() => useChatWebSocket(opts), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>{children}</WebSocketProvider>
      </QueryClientProvider>
    ),
  })
  await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThan(0))
  const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1]!
  act(() => socket.open())
  return { socket, queryClient, ...rendered }
}

class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSING = 2
  static CLOSED = 3
  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  sentMessages: string[] = []

  constructor(public url: string) {
    MockWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sentMessages.push(data)
  }

  close(code?: number) {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.({ code } as CloseEvent)
  }

  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }

  receive(data: object) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)
  }
}

// > Session 15: un-skipped. The hook fetches the upgrade ticket via
// axios (api.post("/ws/ticket", null, { baseURL: "" })), NOT global fetch — the
// old vi.stubGlobal("fetch") stub never intercepted it, so the presence test
// timed out. A bare /ws/ticket MSW handler (src/tests/mocks/handlers.ts) now
// resolves the ticket so the WebSocket is created.
describe("useChatWebSocket", () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    vi.stubGlobal("WebSocket", MockWebSocket)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("rejects usage outside WebSocketProvider", () => {
    expect(() => renderHook(() => useChatWebSocket({ enabled: false }))).toThrow(
      "useChatWebSocket must be used within a WebSocketProvider"
    )
  })

  it("uses the disconnected server snapshot during SSR", () => {
    const client = new QueryClient()
    const Probe = () => {
      const { isConnected } = useChatWebSocket({ enabled: false })
      return <span>{String(isConnected)}</span>
    }

    const html = renderToString(
      <QueryClientProvider client={client}>
        <WebSocketProvider>
          <Probe />
        </WebSocketProvider>
      </QueryClientProvider>
    )

    expect(html).toContain("false")
  })

  it("emits presence updates with last seen information", async () => {
    const presenceSpy = vi.fn()
    const queryClient = new QueryClient()

    const { unmount } = renderHook(
      () =>
        useChatWebSocket({
          enabled: true,
          onPresenceUpdate: presenceSpy,
        }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>
            <WebSocketProvider>{children}</WebSocketProvider>
          </QueryClientProvider>
        ),
      }
    )

    // Wait for the async ticket fetch to complete and WebSocket to be created
    await waitFor(() => {
      expect(MockWebSocket.instances.length).toBeGreaterThan(0)
    })

    const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1]
    expect(socket).toBeDefined()

    act(() => {
      socket!.open()
    })

    act(() => {
      socket!.receive({
        type: "presence",
        user_id: "550e8400-e29b-41d4-a716-446655440000",
        active: true,
        last_seen: "2024-02-01T10:00:00Z",
      })
    })

    expect(presenceSpy).toHaveBeenCalledWith(
      "550e8400-e29b-41d4-a716-446655440000",
      true,
      "2024-02-01T10:00:00Z"
    )

    unmount()
  })

  it("calls onRead + flips read_status in the cache for a read frame from the other user", async () => {
    const onRead = vi.fn()
    const queryClient = new QueryClient()
    queryClient.setQueryData(["chats", CHAT_ID], { id: CHAT_ID, chat_type: "dm" })
    queryClient.setQueryData(["messages", CHAT_ID], makeList([makeMessage({ sender_id: USER_A })]))
    const { socket, unmount } = await mountAndOpen(
      { enabled: true, currentUserId: USER_A, onRead },
      queryClient
    )
    act(() => {
      socket.receive({
        type: "read",
        chat_id: CHAT_ID,
        user_id: USER_B,
        read_at: "2026-01-15T11:00:00Z",
      })
    })
    expect(onRead).toHaveBeenCalledWith(CHAT_ID, USER_B, "2026-01-15T11:00:00Z")
    const cached = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])
    expect(cached?.items[0]?.read_status).toBe(true)
    unmount()
  })

  it.each([
    ["the chat list", ["chats"], { items: [{ id: CHAT_ID, chat_type: "group" }] }],
    ["the chat detail", ["chats", CHAT_ID], { id: CHAT_ID, chat_type: "group" }],
  ])(
    "records a member's read of a group known from %s without marking messages read",
    async (_source, key, cached) => {
      const onRead = vi.fn()
      const queryClient = new QueryClient()
      queryClient.setQueryData(key, cached)
      queryClient.setQueryData(
        ["messages", CHAT_ID],
        makeList([makeMessage({ sender_id: USER_A, read_status: false })])
      )
      const { socket, unmount } = await mountAndOpen(
        { enabled: true, currentUserId: USER_A, onRead },
        queryClient
      )
      act(() => {
        socket.receive({
          type: "read",
          chat_id: CHAT_ID,
          user_id: USER_B,
          read_at: "2026-01-15T11:00:00Z",
        })
      })
      expect(onRead).toHaveBeenCalledWith(CHAT_ID, USER_B, "2026-01-15T11:00:00Z")
      const cached2 = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])
      expect(cached2?.items[0]?.read_status).toBe(false)
      unmount()
    }
  )

  it("still marks a direct chat's messages read when the list knows it as a direct chat", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(["chats"], { items: [{ id: CHAT_ID, chat_type: "dm" }] })
    queryClient.setQueryData(["messages", CHAT_ID], makeList([makeMessage({ sender_id: USER_A })]))
    const { socket, unmount } = await mountAndOpen(
      { enabled: true, currentUserId: USER_A },
      queryClient
    )
    act(() => {
      socket.receive({
        type: "read",
        chat_id: CHAT_ID,
        user_id: USER_B,
        read_at: "2026-01-15T11:00:00Z",
      })
    })
    const cached = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])
    expect(cached?.items[0]?.read_status).toBe(true)
    unmount()
  })

  it("self-echo guard: skips onRead for the current user's own read frame", async () => {
    const onRead = vi.fn()
    const { socket, unmount } = await mountAndOpen({ enabled: true, currentUserId: USER_A, onRead })
    act(() => {
      socket.receive({ type: "read", chat_id: CHAT_ID, user_id: USER_A, read_at: null })
    })
    expect(onRead).not.toHaveBeenCalled()
    unmount()
  })

  it("calls onPresenceUpdate for active and inactive presence frames", async () => {
    const onPresenceUpdate = vi.fn()
    const { socket, unmount } = await mountAndOpen({
      enabled: true,
      onPresenceUpdate,
    })
    act(() => socket.receive({ type: "presence", user_id: USER_B, active: true, last_seen: null }))
    act(() => socket.receive({ type: "presence", user_id: USER_B, active: false, last_seen: null }))
    expect(onPresenceUpdate).toHaveBeenCalledTimes(2)
    expect(onPresenceUpdate).toHaveBeenNthCalledWith(1, USER_B, true, null)
    expect(onPresenceUpdate).toHaveBeenNthCalledWith(2, USER_B, false, null)
    unmount()
  })

  it("rejects retired online frames without notifying presence callbacks", async () => {
    const onPresenceUpdate = vi.fn()
    const { socket, unmount } = await mountAndOpen({
      enabled: true,
      onPresenceUpdate,
    })
    await withExpectedConsole(
      "error",
      "[ws] Invalid frame dropped",
      () => {
        act(() => socket.receive({ type: "online", user_id: USER_B, status: true }))
        act(() => socket.receive({ type: "online", user_id: USER_B, status: false }))
      },
      2
    )
    expect(onPresenceUpdate).not.toHaveBeenCalled()
    unmount()
  })

  it("applies a message_edited frame to the cache", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(
      ["messages", CHAT_ID],
      makeList([
        makeMessage({
          content: "old",
          reactions: [{ emoji: "💙", count: 2, reacted_by_me: true }],
        }),
        makeMessage({ id: "55555555-5555-4555-8555-555555555555", content: "untouched" }),
      ])
    )
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [
        makeChat({
          last_message: makeMessage({ content: "old" }),
          unread_count: 3,
        }),
        makeChat({
          id: OTHER_CHAT_ID,
          last_message: makeMessage({
            id: OTHER_MSG_ID,
            chat_id: OTHER_CHAT_ID,
            content: "newer message in another chat",
          }),
          unread_count: 1,
        }),
      ],
      has_more: false,
      next_cursor: null,
    })
    const { socket, unmount } = await mountAndOpen({ enabled: true }, queryClient)
    act(() => {
      socket.receive({
        type: "message_edited",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        content: "edited!",
        edited_at: "2026-01-15T12:00:00Z",
      })
    })
    const cached = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])
    expect(cached?.items[0]?.content).toBe("edited!")
    expect(cached?.items[1]?.content).toBe("untouched")
    const chats = queryClient.getQueryData<ChatsListResponse>(["chats"])
    expect(chats?.items[0]?.last_message).toMatchObject({
      id: MSG_ID,
      content: "edited!",
      edited_at: "2026-01-15T12:00:00Z",
    })
    expect(chats?.items[0]?.unread_count).toBe(3)
    expect(chats?.items[1]?.last_message?.content).toBe("newer message in another chat")
    expect(cached?.items[0]?.reactions).toEqual([{ emoji: "💙", count: 2, reacted_by_me: true }])

    queryClient.setQueryData<ChatsListResponse>(["chats"], (old) =>
      old
        ? {
            ...old,
            items: old.items.map((chat) =>
              chat.id === CHAT_ID
                ? {
                    ...chat,
                    last_message: makeMessage({
                      id: OTHER_MSG_ID,
                      content: "newer message in the same chat",
                      created_at: "2026-01-15T12:05:00Z",
                    }),
                  }
                : chat
            ),
          }
        : old
    )
    act(() => {
      socket.receive({
        type: "message_edited",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        content: "delayed edit of older message",
        edited_at: "2026-01-15T12:01:00Z",
      })
    })
    expect(
      queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.last_message
    ).toMatchObject({
      id: OTHER_MSG_ID,
      content: "newer message in the same chat",
    })
    unmount()
  })

  it("applies a message_deleted frame to the cache (tombstone)", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(
      ["messages", CHAT_ID],
      makeList([
        makeMessage({
          content: "doomed",
          reactions: [{ emoji: "💙", count: 2, reacted_by_me: true }],
        }),
        makeMessage({ id: "55555555-5555-4555-8555-555555555555", content: "untouched" }),
      ])
    )
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [
        makeChat({ last_message: makeMessage({ content: "doomed" }), unread_count: 2 }),
        makeChat({
          id: OTHER_CHAT_ID,
          last_message: makeMessage({
            id: OTHER_MSG_ID,
            chat_id: OTHER_CHAT_ID,
            content: "other chat preview",
          }),
        }),
      ],
      has_more: false,
      next_cursor: null,
    })
    const { socket, unmount } = await mountAndOpen({ enabled: true }, queryClient)
    act(() => {
      socket.receive({
        type: "message_deleted",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        deleted_at: "2026-01-15T12:30:00Z",
      })
    })
    const cached = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])
    expect(cached?.items[0]?.content).toBe("")
    expect(cached?.items[0]?.deleted_at).toBe("2026-01-15T12:30:00Z")
    expect(cached?.items[1]?.content).toBe("untouched")
    expect(cached?.items[0]?.reactions).toEqual([{ emoji: "💙", count: 2, reacted_by_me: true }])
    const chats = queryClient.getQueryData<ChatsListResponse>(["chats"])
    expect(chats?.items[0]?.last_message).toBeUndefined()
    expect(chats?.items[1]?.last_message).toMatchObject({
      id: OTHER_MSG_ID,
      content: "other chat preview",
    })
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.unread_count).toBe(2)
    unmount()
  })

  it("refreshes the bell when a message is deleted, because its notifications went with it", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(["messages", CHAT_ID], makeList([makeMessage()]))
    queryClient.setQueryData(["notifications", "list"], { pages: [], pageParams: [] })
    const { socket, unmount } = await mountAndOpen({ enabled: true }, queryClient)
    expect(queryClient.getQueryState(["notifications", "list"])?.isInvalidated).toBe(false)
    act(() => {
      socket.receive({
        type: "message_deleted",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        deleted_at: "2026-01-15T12:30:00Z",
      })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(queryClient.getQueryState(["notifications", "list"])?.isInvalidated).toBe(true)
    unmount()
  })

  it("keeps a newer sidebar preview when an older message is deleted", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(["messages", CHAT_ID], makeList([makeMessage()]))
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [
        makeChat({
          last_message: makeMessage({
            id: OTHER_MSG_ID,
            content: "newer preview",
          }),
        }),
      ],
      has_more: false,
      next_cursor: null,
    })
    const { socket, unmount } = await mountAndOpen({ enabled: true }, queryClient)
    act(() => {
      socket.receive({
        type: "message_deleted",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        deleted_at: "2026-01-15T12:30:00Z",
      })
    })
    expect(
      queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.last_message
    ).toMatchObject({ id: OTHER_MSG_ID, content: "newer preview" })
    unmount()
  })
  it("still invalidates the sidebar when the target chat has no preview", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(["messages", CHAT_ID], makeList([makeMessage()]))
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [makeChat({ last_message: undefined })],
      has_more: false,
      next_cursor: null,
    })
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
    const { socket, unmount } = await mountAndOpen({ enabled: true }, queryClient)
    invalidateQueries.mockClear()
    act(() => {
      socket.receive({
        type: "message_deleted",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        deleted_at: "2026-01-15T12:30:00Z",
      })
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chats"],
      refetchType: "active",
    })
    unmount()
  })
  it("does not let a delayed edit resurrect a deleted message or its preview", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(
      ["messages", CHAT_ID],
      makeList([
        makeMessage({
          content: "",
          attachments: [],
          edited_at: "2026-01-15T12:00:00Z",
          deleted_at: "2026-01-15T12:30:00Z",
        }),
      ])
    )
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [makeChat({ last_message: makeMessage({ content: "doomed" }) })],
      has_more: false,
      next_cursor: null,
    })
    const { socket, unmount } = await mountAndOpen({ enabled: true }, queryClient)

    act(() => {
      socket.receive({
        type: "message_deleted",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        deleted_at: "2026-01-15T12:30:00Z",
      })
      socket.receive({
        type: "message_edited",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        content: "delayed old content",
        edited_at: "2026-01-15T12:00:00Z",
      })
    })

    const message = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])?.items[0]
    expect(message).toMatchObject({ content: "", deleted_at: "2026-01-15T12:30:00Z" })
    expect(
      queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.last_message
    ).toBeUndefined()
    unmount()
  })

  it("applies peer and actor reactions without double-counting an actor replay", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(["messages", CHAT_ID], makeList([makeMessage({ reactions: [] })]))
    const { socket, unmount } = await mountAndOpen(
      { enabled: true, currentUserId: USER_A },
      queryClient
    )
    act(() => {
      socket.receive({
        type: "reaction_changed",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        user_id: USER_B,
        emoji: "👍",
        action: "added",
      })
    })
    const cached = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])
    expect(cached?.items[0]?.reactions?.[0]).toMatchObject({ emoji: "👍", count: 1 })
    act(() => {
      socket.receive({
        type: "reaction_changed",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        user_id: USER_A,
        emoji: "👍",
        action: "added",
      })
      socket.receive({
        type: "reaction_changed",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        user_id: USER_A,
        emoji: "👍",
        action: "added",
      })
    })
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])?.items[0]
        ?.reactions?.[0]
    ).toMatchObject({ emoji: "👍", count: 2, reacted_by_me: true })
    unmount()
  })

  it("does not throw on error / pong / rate_limit_exceeded frames", async () => {
    const { socket, unmount } = await mountAndOpen({ enabled: true })
    await withExpectedConsole("error", "[WebSocket] Server error:", () => {
      expect(() => {
        act(() => socket.receive({ type: "error", code: "message_too_large", detail: "too big" }))
        act(() => socket.receive({ type: "pong" }))
        act(() => socket.receive({ type: "rate_limit_exceeded" }))
      }).not.toThrow()
    })
    unmount()
  })

  it("ignores an invalid (off-schema) frame without throwing", async () => {
    const { socket, unmount } = await mountAndOpen({ enabled: true })
    await withExpectedConsole("error", "[ws] Invalid frame dropped", () => {
      expect(() => {
        act(() => socket.receive({ type: "new_message", chat_id: "not-a-uuid", message: {} }))
      }).not.toThrow()
    })
    unmount()
  })

  it("reconnects with a new socket after a non-clean close", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(["messages", CHAT_ID], makeList([makeMessage()]))
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [makeChat()],
      has_more: false,
      next_cursor: null,
    })
    const { socket, result, unmount } = await mountAndOpen({ enabled: true }, queryClient)
    expect(MockWebSocket.instances.length).toBe(1)
    expect(queryClient.getQueryState(["messages", CHAT_ID])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(false)
    act(() => result.current.sendJoin(CHAT_ID))
    act(() => socket.close(1006))
    // calculateReconnectDelay(0) is 0–1000ms; a fresh socket is created within ~1s.
    await waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2), {
      timeout: 3000,
    })
    const reconnectedSocket = MockWebSocket.instances[1]!
    act(() => reconnectedSocket.open())
    expect(queryClient.getQueryState(["messages", CHAT_ID])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(true)
    unmount()
  })
})

describe("useChatWebSocket frame-cache helpers", () => {
  it("applyReadFrame: undefined stays undefined", () => {
    expect(applyReadFrame(undefined, { user_id: USER_B, read_at: "x" })).toBeUndefined()
  })

  it("applyReadFrame: flips read_status for messages NOT sent by the reader", () => {
    const list = makeList([
      makeMessage({ id: MSG_ID, sender_id: USER_A, read_status: false }),
      makeMessage({
        id: "55555555-5555-4555-8555-555555555555",
        sender_id: USER_B,
        read_status: false,
      }),
    ])
    const out = applyReadFrame(list, { user_id: USER_B, read_at: "2026-01-15T11:00:00Z" })
    expect(out?.items[0]?.read_status).toBe(true) // sender USER_A, flipped
    expect(out?.items[0]?.read_at).toBe("2026-01-15T11:00:00Z")
    expect(out?.items[1]?.read_status).toBe(false) // reader's own, untouched
  })

  it("applyMessageEditedFrame: replaces content + edited_at on the matched id only", () => {
    const list = makeList([
      makeMessage({ id: MSG_ID, content: "old" }),
      makeMessage({ id: "55555555-5555-4555-8555-555555555555", content: "untouched" }),
    ])
    const out = applyMessageEditedFrame(list, {
      message_id: MSG_ID,
      content: "new",
      edited_at: "t",
    })
    expect(out?.items[0]?.content).toBe("new")
    expect(out?.items[0]?.edited_at).toBe("t")
    expect(out?.items[1]?.content).toBe("untouched")
    expect(
      applyMessageEditedFrame(undefined, { message_id: MSG_ID, content: "n", edited_at: "t" })
    ).toBeUndefined()
  })

  it("applyMessageDeletedFrame: stamps deleted_at + clears content/attachments", () => {
    const list = makeList([
      makeMessage({ id: MSG_ID, content: "x", attachments: [{ id: "a" }] as never }),
    ])
    const out = applyMessageDeletedFrame(list, { message_id: MSG_ID, deleted_at: "d" })
    expect(out?.items[0]?.content).toBe("")
    expect(out?.items[0]?.deleted_at).toBe("d")
    expect(out?.items[0]?.attachments).toEqual([])
    expect(
      applyMessageDeletedFrame(undefined, { message_id: MSG_ID, deleted_at: "d" })
    ).toBeUndefined()
  })

  it("applyReactionChangedFrame: added pushes new, added increments existing", () => {
    const base = makeList([makeMessage({ id: MSG_ID, reactions: undefined as never })])
    const added = applyReactionChangedFrame(base, {
      message_id: MSG_ID,
      emoji: "👍",
      action: "added",
    })
    expect(added?.items[0]?.reactions?.[0]).toMatchObject({ emoji: "👍", count: 1 })
    const more = applyReactionChangedFrame(added, {
      message_id: MSG_ID,
      emoji: "👍",
      action: "added",
    })
    expect(more?.items[0]?.reactions?.[0]?.count).toBe(2)
  })

  it("applyReactionChangedFrame: removed decrements, then splices at zero", () => {
    const start = makeList([
      makeMessage({
        id: MSG_ID,
        reactions: [{ emoji: "👍", count: 2, reacted_by_me: false }] as never,
      }),
    ])
    const dec = applyReactionChangedFrame(start, {
      message_id: MSG_ID,
      emoji: "👍",
      action: "removed",
    })
    expect(dec?.items[0]?.reactions?.[0]?.count).toBe(1)
    const gone = applyReactionChangedFrame(dec, {
      message_id: MSG_ID,
      emoji: "👍",
      action: "removed",
    })
    expect(gone?.items[0]?.reactions).toEqual([])
    expect(
      applyReactionChangedFrame(undefined, { message_id: MSG_ID, emoji: "x", action: "added" })
    ).toBeUndefined()
    expect(
      applyReactionChangedFrame(makeList([makeMessage({ reactions: [] })]), {
        message_id: MSG_ID,
        emoji: "missing",
        action: "removed",
      })?.items[0]?.reactions
    ).toEqual([])
  })

  it("applyReactionChangedFrame: leaves non-matching messages unchanged", () => {
    const list = makeList([
      makeMessage({ id: "66666666-6666-4666-8666-666666666666", reactions: [] }),
    ])
    const out = applyReactionChangedFrame(list, {
      message_id: MSG_ID,
      emoji: "👍",
      action: "added",
    })
    expect(out?.items[0]?.reactions).toEqual([])
  })
})

describe("useChatWebSocket exponential backoffs and ticket exchange failures", () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    vi.stubGlobal("WebSocket", MockWebSocket)
  })

  afterEach(() => {
    server.resetHandlers()
    vi.unstubAllGlobals()
  })

  it("calculateReconnectDelay scales exponentially with attempt number", () => {
    const mathRandomSpy = vi.spyOn(Math, "random").mockReturnValue(0.9)

    // attempt 0: base = 1000 * 2^0 = 1000. delay = Math.floor(0.9 * 1000) = 900
    expect(calculateReconnectDelay(0)).toBe(900)

    // attempt 2: base = 1000 * 2^2 = 4000. delay = Math.floor(0.9 * 4000) = 3600
    expect(calculateReconnectDelay(2)).toBe(3600)

    // attempt 10: base = 1000 * 2^10 = 1024000 -> maxed to 30000. delay = Math.floor(0.9 * 30000) = 27000
    expect(calculateReconnectDelay(10)).toBe(27000)

    mathRandomSpy.mockRestore()
  })

  it("schedules reconnect when ticket exchange fails with HTTP 500", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0)
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    let attempts = 0
    server.use(
      http.post("*/ws/ticket", () => {
        attempts += 1
        // Let exactly one retry run, then model the browser going offline. The
        // hook must skip logging/scheduling the second failure once offline;
        // this keeps the negative-path test deterministic without arbitrary
        // sleeps or an unbounded retry spin.
        if (attempts === 2) online.mockReturnValue(false)
        return new HttpResponse(null, { status: 500 })
      })
    )

    // Mount and wait inside the diagnostic scope. Axios/MSW can settle the
    // first failed request in the same turn as renderHook, so installing the
    // expectation only after mounting would turn an expected transport signal
    // into an unhandled strict-console rejection.
    let rendered: ReturnType<typeof renderHook> | undefined
    await withExpectedConsole(
      "error",
      "[WebSocket] Ticket fetch failed; will retry.",
      async () => {
        rendered = renderHook(() => useChatWebSocket({ enabled: true }), {
          wrapper: ({ children }) => (
            <QueryClientProvider client={new QueryClient()}>
              <WebSocketProvider>{children}</WebSocketProvider>
            </QueryClientProvider>
          ),
        })
        await waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2))
        // Stop the retry loop while the scoped diagnostic expectation is still
        // active. The handler has switched navigator.onLine to false on the
        // second failure, so the hook will not schedule a third request.
        rendered!.unmount()
      },
      1
    )
    expect(MockWebSocket.instances.length).toBe(0)

    online.mockRestore()
    random.mockRestore()
  })

  it("aborts a ticket request after the five-second deadline", () => {
    vi.useFakeTimers()
    let signal: { readonly aborted: boolean } | undefined
    const post = vi.spyOn(api, "post").mockImplementation(((_url, _data, config) => {
      signal = config?.signal
      return new Promise(() => {})
    }) as typeof api.post)

    const rendered = renderHook(() => useChatWebSocket({ enabled: true }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>
          <WebSocketProvider>{children}</WebSocketProvider>
        </QueryClientProvider>
      ),
    })

    expect(signal?.aborted).toBe(false)
    act(() => vi.advanceTimersByTime(5_000))
    expect(signal?.aborted).toBe(true)

    rendered.unmount()
    post.mockRestore()
    vi.useRealTimers()
  })

  it.each([401, 403])("aborts without reconnecting for HTTP %s", async (status) => {
    let attempts = 0
    server.use(
      http.post("*/ws/ticket", () => {
        attempts += 1
        return new HttpResponse(null, { status })
      })
    )
    await withExpectedConsole(
      "error",
      "[WebSocket] Session invalid (status %s); aborting connection.",
      async () => {
        const rendered = renderHook(() => useChatWebSocket({ enabled: true }), {
          wrapper: ({ children }) => (
            <QueryClientProvider client={new QueryClient()}>
              <WebSocketProvider>{children}</WebSocketProvider>
            </QueryClientProvider>
          ),
        })
        await waitFor(() =>
          expect(
            getStrictConsoleDiagnostics().some((diagnostic) =>
              String(diagnostic.args[0] ?? "").includes(
                "[WebSocket] Session invalid (status %s); aborting connection."
              )
            )
          ).toBe(true)
        )
        expect(attempts).toBe(1)
        expect(MockWebSocket.instances).toHaveLength(0)
        rendered.unmount()
      }
    )
  })

  it("keeps reconnecting at the longest delay after ten consecutive closes", async () => {
    const mathRandomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5)
    const postSpy = vi
      .spyOn(api, "post")
      .mockImplementation((() =>
        Promise.resolve({ data: { ticket: "test-ticket", expires_in: 15 } })) as typeof api.post)
    let unmount: (() => void) | undefined
    try {
      const mounted = await mountAndOpen({ enabled: true })
      unmount = mounted.unmount
      expect(MockWebSocket.instances.length).toBe(1)
      vi.useFakeTimers()

      const delays = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 15_000]
      for (const [index, delay] of delays.entries()) {
        const currentSocket = MockWebSocket.instances[MockWebSocket.instances.length - 1]!
        act(() => {
          currentSocket.close(1006)
        })
        await act(() => vi.advanceTimersByTimeAsync(delay - 1))
        expect(MockWebSocket.instances.length).toBe(index + 1)
        await act(() => vi.advanceTimersByTimeAsync(1))
        expect(MockWebSocket.instances.length).toBe(index + 2)
      }

      for (let extraAttempt = 0; extraAttempt < 2; extraAttempt += 1) {
        const lastSocket = MockWebSocket.instances[MockWebSocket.instances.length - 1]!
        act(() => {
          lastSocket.close(1006)
        })
        await act(() => vi.advanceTimersByTimeAsync(14_999))
        expect(MockWebSocket.instances.length).toBe(11 + extraAttempt)
        await act(() => vi.advanceTimersByTimeAsync(1))
        expect(MockWebSocket.instances.length).toBe(12 + extraAttempt)
      }

      expect(
        getStrictConsoleDiagnostics().some((diagnostic) =>
          String(diagnostic.args[0] ?? "").includes(
            "[ws] Max reconnect attempts reached; giving up. Manual reconnect required."
          )
        )
      ).toBe(false)
    } finally {
      unmount?.()
      postSpy.mockRestore()
      mathRandomSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe("useChatWebSocket outgoing controls and lifecycle edges", () => {
  beforeEach(() => {
    MockWebSocket.instances = []
    vi.stubGlobal("WebSocket", MockWebSocket)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("throttles REST typing and swallows transient failures", async () => {
    const sendTypingSpy = vi.spyOn(chatApi, "sendTyping").mockResolvedValue(undefined)
    const { result, unmount } = renderHook(() => useChatWebSocket({ enabled: false }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>
          <WebSocketProvider>{children}</WebSocketProvider>
        </QueryClientProvider>
      ),
    })

    act(() => {
      result.current.sendTyping(CHAT_ID)
      result.current.sendTyping(CHAT_ID)
    })
    await waitFor(() => expect(sendTypingSpy).toHaveBeenCalledTimes(1))

    sendTypingSpy.mockRejectedValueOnce(new Error("offline"))
    await act(async () => {
      result.current.sendTyping("55555555-5555-4555-8555-555555555555")
      await Promise.resolve()
    })
    expect(sendTypingSpy).toHaveBeenCalledTimes(2)

    unmount()
    sendTypingSpy.mockRestore()
  })

  it("does not expose a read sender because REST owns receipts", async () => {
    const { socket, result, unmount } = await mountAndOpen({ enabled: true })

    expect(result.current).not.toHaveProperty("sendRead")
    expect(socket.sentMessages).not.toContain(expect.stringContaining('"type":"read"'))
    unmount()
  })

  it("queues a room join before open, rejoins on open, and leaves safely", async () => {
    const queryClient = new QueryClient()
    const rendered = renderHook(() => useChatWebSocket({ enabled: true }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <WebSocketProvider>{children}</WebSocketProvider>
        </QueryClientProvider>
      ),
    })
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1))
    const socket = MockWebSocket.instances[0]!

    act(() => rendered.result.current.sendLeave("55555555-5555-4555-8555-555555555555"))
    expect(socket.sentMessages).toEqual([])
    act(() => rendered.result.current.sendJoin(CHAT_ID))
    expect(socket.sentMessages).toEqual([])
    act(() => socket.open())
    expect(socket.sentMessages).toContain(`{"type":"join","room":"${CHAT_ID}"}`)

    act(() => rendered.result.current.sendLeave("55555555-5555-4555-8555-555555555555"))
    expect(socket.sentMessages).toContain(
      '{"type":"leave","room":"55555555-5555-4555-8555-555555555555"}'
    )
    act(() => rendered.result.current.sendLeave(CHAT_ID))
    expect(socket.sentMessages).toContain(`{"type":"leave","room":"${CHAT_ID}"}`)
    rendered.unmount()
  })

  it("uses the secure websocket scheme on HTTPS pages", async () => {
    const originalWindow = window
    const secureLocation = new Proxy(originalWindow.location, {
      get(target, property) {
        if (property === "protocol") return "https:"
        // Location accessors are Web IDL brand-checked; keep the real object
        // as their receiver instead of forwarding the Proxy.
        return Reflect.get(target, property, target)
      },
    })
    vi.stubGlobal(
      "window",
      new Proxy(originalWindow, {
        get(target, property) {
          if (property === "location") return secureLocation
          return Reflect.get(target, property, target)
        },
      })
    )

    const { socket, unmount } = await mountAndOpen({ enabled: true })
    expect(socket.url).toMatch(/^wss:\/\//)
    unmount()
  })

  it("swallows join/leave races without emitting an invalid application heartbeat", async () => {
    const queryClient = new QueryClient()
    const rendered = renderHook(() => useChatWebSocket({ enabled: true }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <WebSocketProvider>{children}</WebSocketProvider>
        </QueryClientProvider>
      ),
    })
    await waitFor(() => expect(MockWebSocket.instances.length).toBe(1))
    const socket = MockWebSocket.instances[0]!
    act(() => rendered.result.current.sendJoin(CHAT_ID))
    vi.useFakeTimers()
    socket.send = () => {
      throw new Error("socket closed")
    }
    expect(() => act(() => socket.open())).not.toThrow()
    expect(() => act(() => rendered.result.current.sendLeave(CHAT_ID))).not.toThrow()

    socket.send = (data: string) => socket.sentMessages.push(data)
    act(() => socket.open())
    act(() => vi.advanceTimersByTime(30_000))
    // ws-hub owns the heartbeat with WebSocket control frames.  The browser
    // must not send an application JSON ping, which is rejected by the hub's
    // client-command allowlist.
    expect(socket.sentMessages).not.toContain('{"type":"ping"}')
    const sentCount = socket.sentMessages.length
    socket.readyState = MockWebSocket.CLOSING
    act(() => vi.advanceTimersByTime(30_000))
    expect(socket.sentMessages).toHaveLength(sentCount)
    rendered.unmount()
  })

  it("does not connect on online event while disabled", () => {
    const { unmount } = renderHook(() => useChatWebSocket({ enabled: false }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>
          <WebSocketProvider>{children}</WebSocketProvider>
        </QueryClientProvider>
      ),
    })
    act(() => window.dispatchEvent(new Event("online")))
    expect(MockWebSocket.instances).toHaveLength(0)
    unmount()
  })

  it("swallows direct join races and reports socket errors", async () => {
    const { socket, result, unmount } = await mountAndOpen({ enabled: true })
    socket.send = () => {
      throw new Error("socket closed")
    }
    await withExpectedConsole("error", "[WebSocket] Error:", () => {
      expect(() => {
        act(() => result.current.sendJoin("55555555-5555-4555-8555-555555555555"))
        socket.onerror?.(new Event("error"))
      }).not.toThrow()
    })
    unmount()
  })

  it("swallows a WebSocket constructor failure after ticket exchange", async () => {
    class ThrowingWebSocket {
      constructor() {
        throw new Error("WebSocket unavailable")
      }
    }
    vi.stubGlobal("WebSocket", ThrowingWebSocket)
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    await withExpectedConsole("error", "[WebSocket] Failed to connect:", async () => {
      const rendered = renderHook(() => useChatWebSocket({ enabled: true }), {
        wrapper: ({ children }) => (
          <QueryClientProvider client={qc}>
            <WebSocketProvider>{children}</WebSocketProvider>
          </QueryClientProvider>
        ),
      })
      try {
        await waitFor(() =>
          expect(
            getStrictConsoleDiagnostics().some((diagnostic) =>
              String(diagnostic.args[0] ?? "").includes("[WebSocket] Failed to connect:")
            )
          ).toBe(true)
        )
      } finally {
        rendered.unmount()
        qc.clear()
      }
    })
  })

  it("does not open a second socket when online fires while open", async () => {
    const { unmount } = await mountAndOpen({ enabled: true })
    act(() => window.dispatchEvent(new Event("online")))
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(MockWebSocket.instances).toHaveLength(1)
    unmount()
  })

  it("logs and drops a frame when validation throws", async () => {
    const parseSpy = vi.spyOn(wsMessageSchema, "parseWsMessage").mockImplementation(() => {
      throw new Error("validator failure")
    })
    const { socket, unmount } = await mountAndOpen({ enabled: true })
    await withExpectedConsole("error", "[WebSocket] Failed to parse message:", () => {
      expect(() => {
        act(() => socket.receive({ type: "pong" }))
      }).not.toThrow()
    })
    parseSpy.mockRestore()
    unmount()
  })

  it.each([1000, 4001, 4003])("does not reconnect after terminal close code %s", async (code) => {
    const { socket, unmount } = await mountAndOpen({ enabled: true })
    expect(MockWebSocket.instances).toHaveLength(1)
    act(() => socket.close(code))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(MockWebSocket.instances).toHaveLength(1)
    unmount()
  })

  it("expires typing entries and rejects a per-chat overflow", async () => {
    const { socket, result, unmount } = await mountAndOpen({ enabled: true })

    vi.useFakeTimers()
    const otherChat = "77777777-7777-4777-8777-777777777777"
    act(() =>
      socket.receive({
        type: "typing",
        chat_id: otherChat,
        user_id: "88888888-8888-4888-8888-888888888888",
        user_name: "Other chat",
      })
    )
    expect(result.current.getTypingUsersForChat(CHAT_ID)).toEqual([])
    act(() =>
      socket.receive({
        type: "typing",
        chat_id: CHAT_ID,
        user_id: "00000000-0000-4000-8000-000000000001",
        user_name: "First",
      })
    )
    act(() =>
      socket.receive({
        type: "typing",
        chat_id: CHAT_ID,
        user_id: "00000000-0000-4000-8000-000000000001",
        user_name: "Updated",
      })
    )
    expect(result.current.getTypingUsersForChat(CHAT_ID)[0]?.userName).toBe("Updated")
    for (let index = 0; index < 21; index += 1) {
      const userId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
      act(() =>
        socket.receive({
          type: "typing",
          chat_id: CHAT_ID,
          user_id: userId,
          user_name: `User ${index}`,
        })
      )
    }
    expect(result.current.getTypingUsersForChat(CHAT_ID)).toHaveLength(20)

    act(() => vi.advanceTimersByTime(3_000))
    expect(result.current.getTypingUsersForChat(CHAT_ID)).toEqual([])
    unmount()
  })

  it("handles a typing timeout that races with cleanup", async () => {
    const { socket, unmount, result } = await mountAndOpen({ enabled: true })
    const typingUserId = "00000000-0000-4000-8000-000000000099"

    vi.useFakeTimers()
    // Suppress clearTimeout so the first entry's timer still fires after replacement.
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {})
    try {
      act(() =>
        socket.receive({
          type: "typing",
          chat_id: CHAT_ID,
          user_id: typingUserId,
          user_name: "Racer",
        })
      )
      expect(result.current.getTypingUsersForChat(CHAT_ID)).toEqual([
        { userId: typingUserId, userName: "Racer" },
      ])

      act(() => vi.advanceTimersByTime(2_000))
      act(() =>
        socket.receive({
          type: "typing",
          chat_id: CHAT_ID,
          user_id: typingUserId,
          user_name: "Updated",
        })
      )
      expect(result.current.getTypingUsersForChat(CHAT_ID)).toEqual([
        { userId: typingUserId, userName: "Updated" },
      ])

      act(() => vi.advanceTimersByTime(1_000))
      expect(result.current.getTypingUsersForChat(CHAT_ID)).toEqual([
        { userId: typingUserId, userName: "Updated" },
      ])

      act(() => vi.advanceTimersByTime(2_000))
      expect(result.current.getTypingUsersForChat(CHAT_ID)).toEqual([])
    } finally {
      clearTimeoutSpy.mockRestore()
    }
    unmount()
  })

  it("trims the cache on incoming messages and ignores duplicates", async () => {
    const queryClient = new QueryClient()
    const initial = Array.from({ length: 200 }, (_, index) =>
      makeMessage({
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      })
    )
    queryClient.setQueryData(["messages", CHAT_ID], {
      ...makeList(initial),
      has_more: true,
      next_cursor: "recoverable-older-edge",
    })
    queryClient.setQueryData(["chats"], {
      items: [
        { id: CHAT_ID, unread_count: 2 },
        { id: "55555555-5555-4555-8555-555555555555", unread_count: 4 },
      ],
    })
    const { socket, unmount } = await mountAndOpen({ enabled: true }, queryClient)

    act(() => {
      socket.receive({
        type: "new_message",
        chat_id: CHAT_ID,
        message: makeMessage({ id: MSG_ID, sender_id: USER_B }),
      })
    })
    await act(async () => Promise.resolve())
    const afterAppend = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])
    expect(afterAppend?.items).toHaveLength(200)
    expect(afterAppend?.items.at(-1)?.id).toBe(MSG_ID)
    expect(
      queryClient.getQueryData<{ items: Array<{ unread_count: number }> }>(["chats"])?.items[0]
        ?.unread_count
    ).toBe(3)

    act(() => {
      socket.receive({
        type: "new_message",
        chat_id: CHAT_ID,
        message: makeMessage({ id: MSG_ID, sender_id: USER_B }),
      })
    })
    const afterDuplicate = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_ID])
    expect(afterDuplicate?.items).toHaveLength(200)
    expect(afterDuplicate?.items.at(-1)?.id).toBe(MSG_ID)
    unmount()
  })

  it("coalesces a synchronous burst of notification-affecting frames into one invalidation", async () => {
    const queryClient = new QueryClient()
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
    const { socket, unmount } = await mountAndOpen(
      { enabled: true, currentUserId: USER_A },
      queryClient
    )
    invalidateQueries.mockClear()

    act(() => {
      socket.receive({
        type: "new_message",
        chat_id: CHAT_ID,
        message: makeMessage({ id: MSG_ID, sender_id: USER_B }),
      })
      socket.receive({
        type: "read",
        chat_id: CHAT_ID,
        user_id: USER_A,
        read_at: null,
      })
      socket.receive({
        type: "message_deleted",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        deleted_at: "2026-01-15T12:30:00Z",
      })
    })
    await act(async () => {
      await Promise.resolve()
    })

    const notificationCalls = invalidateQueries.mock.calls.filter(
      ([filters]) =>
        Array.isArray(filters?.queryKey) &&
        filters.queryKey.length === NOTIFICATIONS_QUERY_KEY.length &&
        filters.queryKey.every((part, index) => part === NOTIFICATIONS_QUERY_KEY[index])
    )
    expect(notificationCalls).toHaveLength(1)
    expect(notificationCalls[0]?.[0]).toEqual({ queryKey: NOTIFICATIONS_QUERY_KEY })
    unmount()
  })

  it("marks pending coalesced notification invalidation stale without refetch on unmount before microtask flush", async () => {
    const queryClient = new QueryClient()
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
    const { socket, unmount } = await mountAndOpen(
      { enabled: true, currentUserId: USER_A },
      queryClient
    )
    invalidateQueries.mockClear()

    act(() => {
      socket.receive({
        type: "new_message",
        chat_id: CHAT_ID,
        message: makeMessage({ id: MSG_ID, sender_id: USER_B }),
      })
      socket.receive({
        type: "read",
        chat_id: CHAT_ID,
        user_id: USER_A,
        read_at: null,
      })
      socket.receive({
        type: "message_deleted",
        chat_id: CHAT_ID,
        message_id: MSG_ID,
        deleted_at: "2026-01-15T12:30:00Z",
      })
      unmount()
    })
    await act(async () => {
      await Promise.resolve()
    })

    const notificationCalls = invalidateQueries.mock.calls.filter(
      ([filters]) =>
        Array.isArray(filters?.queryKey) &&
        filters.queryKey.length === NOTIFICATIONS_QUERY_KEY.length &&
        filters.queryKey.every((part, index) => part === NOTIFICATIONS_QUERY_KEY[index])
    )
    expect(notificationCalls).toEqual([
      [{ queryKey: NOTIFICATIONS_QUERY_KEY, refetchType: "none" }],
    ])
  })
})
