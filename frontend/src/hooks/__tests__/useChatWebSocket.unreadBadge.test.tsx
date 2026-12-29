import { act, cleanup, renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  logError: vi.fn(),
}))

class ScriptedWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static instances: ScriptedWebSocket[] = []

  readonly url: string
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null

  constructor(url: string) {
    this.url = url
    ScriptedWebSocket.instances.push(this)
  }

  send(_data: string) {}

  open() {
    this.readyState = ScriptedWebSocket.OPEN
    this.onopen?.()
  }

  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent)
  }

  close(code = 1000, reason = "") {
    this.readyState = ScriptedWebSocket.CLOSED
    this.onclose?.({ code, reason } as CloseEvent)
  }
}

vi.mock("@/api/client", () => ({ default: { post: mocks.apiPost } }))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import type { Chat, ChatsListResponse, Message, MessagesListResponse } from "@/api/chat"
import { clearReplayCheckpoints } from "../chatReplayCheckpoints"
import {
  useChatWebSocket,
  WebSocketProvider,
  type UseChatWebSocketOptions,
} from "../useChatWebSocket"

const ME = "11111111-1111-4111-8111-111111111111"
const PEER = "22222222-2222-4222-8222-222222222222"
const ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

const MSG_LOW = "33333333-3333-4333-8333-333333333331"
const MSG_MID = "33333333-3333-4333-8333-333333333332"
const MSG_HIGH = "33333333-3333-4333-8333-333333333333"

const TIME_OLDER = "2026-08-25T11:59:00.000Z"
const TIME_BASE = "2026-08-25T12:00:00.000Z"
const TIME_NEWER = "2026-08-25T12:01:00.000Z"

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: MSG_MID,
    chat_id: ROOM,
    sender_id: PEER,
    content: "hello",
    created_at: TIME_BASE,
    read_status: false,
    attachments: [],
    ...overrides,
  }
}

function makeChat(lastMessage: Message | null | undefined, unreadCount = 3): Chat {
  return {
    id: ROOM,
    chat_type: "dm",
    participants: [],
    ...(lastMessage === undefined ? {} : { last_message: lastMessage }),
    unread_count: unreadCount,
    created_at: TIME_OLDER,
    updated_at: TIME_BASE,
  }
}

function seedChat(queryClient: QueryClient, lastMessage: Message | null | undefined) {
  queryClient.setQueryData<ChatsListResponse>(["chats"], {
    items: [makeChat(lastMessage, 3)],
    has_more: false,
    next_cursor: null,
  })
}

async function connect(options: UseChatWebSocketOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider>{children}</WebSocketProvider>
    </QueryClientProvider>
  )
  const hook = renderHook((props: UseChatWebSocketOptions) => useChatWebSocket(props), {
    wrapper,
    initialProps: { enabled: true, currentUserId: ME, ...options },
  })
  await flush()
  const socket = ScriptedWebSocket.instances.at(-1)!
  act(() => socket.open())
  return { ...hook, socket, queryClient }
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 7, 25, 12) })
  vi.clearAllMocks()
  window.sessionStorage.clear()
  clearReplayCheckpoints(ME)
  ScriptedWebSocket.instances = []
  vi.stubGlobal("WebSocket", ScriptedWebSocket)
  mocks.apiPost.mockReset().mockResolvedValue({ data: { ticket: "synthetic", expires_in: 15 } })
})

afterEach(() => {
  cleanup()
  clearReplayCheckpoints(ME)
  window.sessionStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("useChatWebSocket unread badge counting on new_message", () => {
  it("updates last_message and increments unread_count for a newer peer message", async () => {
    const { socket, queryClient } = await connect()
    const current = makeMessage({ id: MSG_MID, created_at: TIME_BASE })
    const incoming = makeMessage({ id: MSG_LOW, created_at: TIME_NEWER, content: "newer" })
    seedChat(queryClient, current)

    act(() => socket.receive({ type: "new_message", chat_id: ROOM, message: incoming }))

    const chat = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items[0]!
    expect(chat.last_message).toStrictEqual(incoming)
    expect(chat.unread_count).toBe(4)
  })

  it("updates last_message and increments unread_count when timestamp matches and id is greater", async () => {
    const { socket, queryClient } = await connect()
    const current = makeMessage({ id: MSG_MID, created_at: TIME_BASE })
    const incoming = makeMessage({ id: MSG_HIGH, created_at: TIME_BASE, content: "tie-break" })
    seedChat(queryClient, current)

    act(() => socket.receive({ type: "new_message", chat_id: ROOM, message: incoming }))

    const chat = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items[0]!
    expect(chat.last_message).toStrictEqual(incoming)
    expect(chat.unread_count).toBe(4)
  })

  it.each([undefined, null])(
    "updates last_message and increments unread_count when last_message is %j",
    async (initialLastMessage) => {
      const { socket, queryClient } = await connect()
      const incoming = makeMessage({ id: MSG_MID, created_at: TIME_BASE, content: "first" })
      seedChat(queryClient, initialLastMessage)

      act(() => socket.receive({ type: "new_message", chat_id: ROOM, message: incoming }))

      const chat = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items[0]!
      expect(chat.last_message).toStrictEqual(incoming)
      expect(chat.unread_count).toBe(4)
    }
  )

  it("does not increment unread_count for a peer message equal to last_message while still caching it", async () => {
    const { socket, queryClient } = await connect()
    const current = makeMessage({ id: MSG_MID, created_at: TIME_BASE, content: "already counted" })
    seedChat(queryClient, current)

    act(() => socket.receive({ type: "new_message", chat_id: ROOM, message: current }))

    const chat = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items[0]!
    expect(chat.last_message).toBe(current)
    expect(chat.unread_count).toBe(3)
    expect(queryClient.getQueryData<MessagesListResponse>(["messages", ROOM])?.items).toStrictEqual(
      [current]
    )
  })

  it.each([
    ["earlier timestamp", { id: MSG_HIGH, created_at: TIME_OLDER }],
    ["same timestamp with smaller id", { id: MSG_LOW, created_at: TIME_BASE }],
  ])(
    "does not increment unread_count for an older peer message (%s) while still caching it",
    async (_label, overrides) => {
      const { socket, queryClient } = await connect()
      const current = makeMessage({ id: MSG_MID, created_at: TIME_BASE, content: "latest" })
      const older = makeMessage({ ...overrides, content: "older" })
      seedChat(queryClient, current)

      act(() => socket.receive({ type: "new_message", chat_id: ROOM, message: older }))

      const chat = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items[0]!
      expect(chat.last_message).toBe(current)
      expect(chat.unread_count).toBe(3)
      expect(
        queryClient.getQueryData<MessagesListResponse>(["messages", ROOM])?.items
      ).toStrictEqual([older])
    }
  )

  it("updates last_message without incrementing unread_count for a newer self-authored message", async () => {
    const { socket, queryClient } = await connect()
    const current = makeMessage({ id: MSG_MID, created_at: TIME_BASE })
    const ownNewer = makeMessage({
      id: MSG_HIGH,
      sender_id: ME,
      created_at: TIME_NEWER,
      content: "my reply",
    })
    seedChat(queryClient, current)

    act(() => socket.receive({ type: "new_message", chat_id: ROOM, message: ownNewer }))

    const chat = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items[0]!
    expect(chat.last_message).toStrictEqual(ownNewer)
    expect(chat.unread_count).toBe(3)
  })

  it("keeps last_message and unread_count unchanged when cached last_message has an unreadable timestamp", async () => {
    const { socket, queryClient } = await connect()
    const corrupt = makeMessage({ id: MSG_LOW, created_at: "not-a-timestamp" })
    const incoming = makeMessage({ id: MSG_HIGH, created_at: TIME_NEWER, content: "new" })
    seedChat(queryClient, corrupt)

    act(() => socket.receive({ type: "new_message", chat_id: ROOM, message: incoming }))

    const chat = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items[0]!
    expect(chat.last_message).toBe(corrupt)
    expect(chat.unread_count).toBe(3)
  })
})
