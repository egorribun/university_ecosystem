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
  applyReadFrame,
  useChatWebSocket,
  WebSocketProvider,
  type UseChatWebSocketOptions,
} from "../useChatWebSocket"

const ME = "11111111-1111-4111-8111-111111111111"
const PEER = "22222222-2222-4222-8222-222222222222"
const ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const READ_AT = "2026-08-25T12:00:00.123456Z"

const MSG_EARLIER = "33333333-3333-4333-8333-333333333331"
const MSG_EQUAL_UTC = "33333333-3333-4333-8333-333333333332"
const MSG_EQUAL_OFFSET = "33333333-3333-4333-8333-333333333333"
const MSG_AFTER_MICRO = "33333333-3333-4333-8333-333333333334"
const MSG_AFTER_MINUTE = "33333333-3333-4333-8333-333333333335"
const MSG_BY_READER = "33333333-3333-4333-8333-333333333336"
const MSG_BAD_DATE = "33333333-3333-4333-8333-333333333337"

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))

function makeMessage(overrides: Partial<Message>): Message {
  return {
    id: MSG_EARLIER,
    chat_id: ROOM,
    sender_id: ME,
    content: "hello",
    created_at: "2026-08-25T11:59:00.000000Z",
    read_status: false,
    read_at: null,
    attachments: [],
    ...overrides,
  }
}

function makeChat(chatType: Chat["chat_type"]): Chat {
  return {
    id: ROOM,
    ...(chatType === undefined ? {} : { chat_type: chatType }),
    participants: [],
    unread_count: 0,
    created_at: "2026-08-25T11:00:00.000Z",
    updated_at: "2026-08-25T11:00:00.000Z",
  }
}

function makeHistory(items: Message[]): MessagesListResponse {
  return { items, has_more: false, next_cursor: null }
}

async function connect(options: UseChatWebSocketOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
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
  return { ...hook, socket, queryClient, invalidateQueries }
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

describe("applyReadFrame", () => {
  it("returns undefined when the cache is undefined", () => {
    expect(applyReadFrame(undefined, { user_id: PEER, read_at: READ_AT })).toBeUndefined()
  })

  it("marks only non-reader messages at or before read_at as read", () => {
    const earlier = makeMessage({ id: MSG_EARLIER, created_at: "2026-08-25T11:59:00.000000Z" })
    const equalUtc = makeMessage({ id: MSG_EQUAL_UTC, created_at: "2026-08-25T12:00:00.123456Z" })
    const equalOffset = makeMessage({
      id: MSG_EQUAL_OFFSET,
      created_at: "2026-08-25T15:00:00.123456+03:00",
    })
    const afterMicro = makeMessage({
      id: MSG_AFTER_MICRO,
      created_at: "2026-08-25T12:00:00.123457Z",
    })
    const afterMinute = makeMessage({
      id: MSG_AFTER_MINUTE,
      created_at: "2026-08-25T12:01:00.000000Z",
    })
    const byReader = makeMessage({
      id: MSG_BY_READER,
      sender_id: PEER,
      created_at: "2026-08-25T11:50:00.000000Z",
    })
    const badDate = makeMessage({ id: MSG_BAD_DATE, created_at: "not-a-timestamp" })

    const cache = makeHistory([
      earlier,
      equalUtc,
      equalOffset,
      afterMicro,
      afterMinute,
      byReader,
      badDate,
    ])
    const updated = applyReadFrame(cache, { user_id: PEER, read_at: READ_AT })!

    expect(updated.items[0]).toMatchObject({ id: MSG_EARLIER, read_status: true, read_at: READ_AT })
    expect(updated.items[1]).toMatchObject({
      id: MSG_EQUAL_UTC,
      read_status: true,
      read_at: READ_AT,
    })
    expect(updated.items[2]).toMatchObject({
      id: MSG_EQUAL_OFFSET,
      read_status: true,
      read_at: READ_AT,
    })
    expect(updated.items[3]).toBe(afterMicro)
    expect(updated.items[4]).toBe(afterMinute)
    expect(updated.items[5]).toBe(byReader)
    expect(updated.items[6]).toBe(badDate)
  })

  it.each([null, "", "not-a-timestamp"])(
    "returns the exact same cache reference when read_at is %j",
    (readAt) => {
      const cache = makeHistory([makeMessage({ id: MSG_EARLIER })])
      expect(applyReadFrame(cache, { user_id: PEER, read_at: readAt })).toBe(cache)
    }
  )

  it.each([
    [
      "keeps a newer existing read_at when an older read frame arrives",
      "2026-08-25T12:05:00.000000Z",
      READ_AT,
      "2026-08-25T12:05:00.000000Z",
    ],
    [
      "advances read_at when a newer read frame arrives",
      "2026-08-25T12:05:00.000000Z",
      "2026-08-25T12:10:00.000000Z",
      "2026-08-25T12:10:00.000000Z",
    ],
    [
      "replaces an unparseable existing read_at with a valid incoming timestamp",
      "not-a-timestamp",
      READ_AT,
      READ_AT,
    ],
    [
      "keeps a newer existing read_at across a sub-millisecond regression",
      "2026-08-25T12:00:00.123457Z",
      READ_AT,
      "2026-08-25T12:00:00.123457Z",
    ],
  ])("%s", (_label, existingReadAt, incomingReadAt, expectedReadAt) => {
    const alreadyRead = makeMessage({
      id: MSG_EARLIER,
      read_status: true,
      read_at: existingReadAt,
    })
    const cache = makeHistory([alreadyRead])
    const updated = applyReadFrame(cache, { user_id: PEER, read_at: incomingReadAt })!

    expect(updated.items[0]).toMatchObject({
      id: MSG_EARLIER,
      read_status: true,
      read_at: expectedReadAt,
    })
  })

  it.each([
    ["the exact same read_at timestamp", READ_AT, READ_AT],
    [
      "an equivalent read_at instant with a different offset",
      "2026-08-25T15:00:00.123456+03:00",
      READ_AT,
    ],
    ["an older incoming read_at timestamp", "2026-08-25T12:05:00.000000Z", READ_AT],
    ["an unparseable incoming read_at timestamp", READ_AT, "not-a-timestamp"],
  ])("preserves cache and item references for %s", (_label, existingReadAt, incomingReadAt) => {
    const alreadyRead = makeMessage({
      id: MSG_EARLIER,
      read_status: true,
      read_at: existingReadAt,
    })
    const cache = makeHistory([alreadyRead])
    const updated = applyReadFrame(cache, { user_id: PEER, read_at: incomingReadAt })

    expect(updated).toBe(cache)
    expect(updated?.items[0]).toBe(alreadyRead)
  })
})

describe("useChatWebSocket read frame handling", () => {
  it.each(["list", "detail"] as const)(
    "patches eligible messages when the %s cache knows the chat is a dm",
    async (source) => {
      const onRead = vi.fn()
      const { socket, queryClient, invalidateQueries } = await connect({ onRead })

      if (source === "list") {
        queryClient.setQueryData<ChatsListResponse>(["chats"], {
          items: [makeChat("dm")],
          has_more: false,
          next_cursor: null,
        })
      } else {
        queryClient.setQueryData<Chat>(["chats", ROOM], makeChat("dm"))
      }

      const earlier = makeMessage({ id: MSG_EARLIER, created_at: "2026-08-25T11:59:00.000000Z" })
      const equal = makeMessage({ id: MSG_EQUAL_UTC, created_at: READ_AT })
      const later = makeMessage({ id: MSG_AFTER_MICRO, created_at: "2026-08-25T12:00:00.123457Z" })
      queryClient.setQueryData<MessagesListResponse>(
        ["messages", ROOM],
        makeHistory([earlier, equal, later])
      )

      act(() => socket.receive({ type: "read", chat_id: ROOM, user_id: PEER, read_at: READ_AT }))

      const items = queryClient.getQueryData<MessagesListResponse>(["messages", ROOM])!.items
      expect(items[0]).toMatchObject({ id: MSG_EARLIER, read_status: true, read_at: READ_AT })
      expect(items[1]).toMatchObject({ id: MSG_EQUAL_UTC, read_status: true, read_at: READ_AT })
      expect(items[2]).toBe(later)
      expect(invalidateQueries).toHaveBeenCalledExactlyOnceWith({
        queryKey: ["messages", ROOM],
        refetchType: "none",
      })
      expect(onRead).toHaveBeenCalledExactlyOnceWith(ROOM, PEER, READ_AT)
    }
  )

  it.each([
    ["group in list", "list", "group"],
    ["group in detail", "detail", "group"],
    ["missing chat metadata", "none", undefined],
    ["undefined chat_type in list", "list", undefined],
    ["undefined chat_type in detail", "detail", undefined],
  ] as const)(
    "does not patch messages for %s but still invalidates and calls onRead",
    async (_label, source, chatType) => {
      const onRead = vi.fn()
      const { socket, queryClient, invalidateQueries } = await connect({ onRead })

      if (source === "list") {
        queryClient.setQueryData<ChatsListResponse>(["chats"], {
          items: [makeChat(chatType)],
          has_more: false,
          next_cursor: null,
        })
      } else if (source === "detail") {
        queryClient.setQueryData<Chat>(["chats", ROOM], makeChat(chatType))
      }

      const initial = makeHistory([
        makeMessage({ id: MSG_EARLIER, created_at: "2026-08-25T11:59:00.000000Z" }),
      ])
      queryClient.setQueryData<MessagesListResponse>(["messages", ROOM], initial)

      act(() => socket.receive({ type: "read", chat_id: ROOM, user_id: PEER, read_at: READ_AT }))

      expect(queryClient.getQueryData<MessagesListResponse>(["messages", ROOM])).toBe(initial)
      expect(invalidateQueries).toHaveBeenCalledExactlyOnceWith({
        queryKey: ["messages", ROOM],
        refetchType: "none",
      })
      expect(onRead).toHaveBeenCalledExactlyOnceWith(ROOM, PEER, READ_AT)
    }
  )
})
