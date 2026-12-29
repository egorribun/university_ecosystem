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

import type { Attachment, Message, MessagesListResponse } from "@/api/chat"
import { clearReplayCheckpoints } from "../chatReplayCheckpoints"
import {
  applyMessageDeletedFrame,
  useChatWebSocket,
  WebSocketProvider,
  type UseChatWebSocketOptions,
} from "../useChatWebSocket"

const ME = "11111111-1111-4111-8111-111111111111"
const PEER = "22222222-2222-4222-8222-222222222222"
const ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

const TARGET_ID = "33333333-3333-4333-8333-333333333331"
const OTHER_TARGET_ID = "33333333-3333-4333-8333-333333333332"
const REPLY_ONE_ID = "33333333-3333-4333-8333-333333333333"
const REPLY_TWO_ID = "33333333-3333-4333-8333-333333333334"
const UNRELATED_REPLY_ID = "33333333-3333-4333-8333-333333333335"
const NULL_QUOTE_ID = "33333333-3333-4333-8333-333333333336"
const ABSENT_QUOTE_ID = "33333333-3333-4333-8333-333333333337"
const ATTACHMENT_ID = "44444444-4444-4444-8444-444444444444"

const EARLIER_DELETED_AT = "2026-08-25T11:30:00.000Z"
const DELETED_AT = "2026-08-25T12:00:00.000Z"

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))

const SAMPLE_ATTACHMENT: Attachment = {
  id: ATTACHMENT_ID,
  url: "/files/note.pdf",
  file_type: "file",
  filename: "note.pdf",
  size: 128,
}

function makeMessage(overrides: Partial<Message>): Message {
  return {
    id: TARGET_ID,
    chat_id: ROOM,
    sender_id: PEER,
    content: "original text",
    created_at: "2026-08-25T11:00:00.000Z",
    read_status: false,
    attachments: [],
    ...overrides,
  }
}

function makeHistory(items: Message[]): MessagesListResponse {
  return { items, has_more: false, next_cursor: null }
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

describe("applyMessageDeletedFrame", () => {
  it("returns undefined when the cache is undefined", () => {
    expect(
      applyMessageDeletedFrame(undefined, { message_id: TARGET_ID, deleted_at: DELETED_AT })
    ).toBeUndefined()
  })

  it("tombstones the target message and empties every matching reply quote", () => {
    const target = makeMessage({
      id: TARGET_ID,
      content: "secret",
      attachments: [SAMPLE_ATTACHMENT],
    })
    const firstReply = makeMessage({
      id: REPLY_ONE_ID,
      sender_id: ME,
      content: "first reply",
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: "Alice",
        content: "secret",
        deleted_at: null,
      },
    })
    const secondReply = makeMessage({
      id: REPLY_TWO_ID,
      sender_id: PEER,
      content: "second reply",
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: null,
        content: "secret",
        deleted_at: null,
      },
    })
    const unrelatedReply = makeMessage({
      id: UNRELATED_REPLY_ID,
      content: "other reply",
      reply_to: {
        id: OTHER_TARGET_ID,
        sender_id: ME,
        sender_name: "Bob",
        content: "keep this",
        deleted_at: null,
      },
    })
    const nullQuote = makeMessage({ id: NULL_QUOTE_ID, reply_to: null })
    const absentQuote = makeMessage({ id: ABSENT_QUOTE_ID, reply_to: undefined })

    const cache = makeHistory([
      target,
      firstReply,
      secondReply,
      unrelatedReply,
      nullQuote,
      absentQuote,
    ])
    const updated = applyMessageDeletedFrame(cache, {
      message_id: TARGET_ID,
      deleted_at: DELETED_AT,
    })!

    expect(updated.items[0]).toMatchObject({
      id: TARGET_ID,
      content: "",
      attachments: [],
      deleted_at: DELETED_AT,
    })
    expect(updated.items[1]).toStrictEqual({
      ...firstReply,
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: "Alice",
        content: "",
        deleted_at: DELETED_AT,
      },
    })
    expect(updated.items[2]).toStrictEqual({
      ...secondReply,
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: null,
        content: "",
        deleted_at: DELETED_AT,
      },
    })
    expect(updated.items[3]).toBe(unrelatedReply)
    expect(updated.items[4]).toBe(nullQuote)
    expect(updated.items[5]).toBe(absentQuote)
  })

  it("empties matching reply quotes even when the deleted original is not in items", () => {
    const reply = makeMessage({
      id: REPLY_ONE_ID,
      content: "reply to older message",
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: "Alice",
        content: "scrolled out of view",
        deleted_at: null,
      },
    })
    const updated = applyMessageDeletedFrame(makeHistory([reply]), {
      message_id: TARGET_ID,
      deleted_at: DELETED_AT,
    })!

    expect(updated.items[0]).toStrictEqual({
      ...reply,
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: "Alice",
        content: "",
        deleted_at: DELETED_AT,
      },
    })
  })

  it("preserves existing deleted_at timestamps on both the message and quoting replies", () => {
    const alreadyDeleted = makeMessage({
      id: TARGET_ID,
      content: "",
      attachments: [],
      deleted_at: EARLIER_DELETED_AT,
    })
    const reply = makeMessage({
      id: REPLY_ONE_ID,
      content: "still here",
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: "Alice",
        content: "",
        deleted_at: EARLIER_DELETED_AT,
      },
    })
    const updated = applyMessageDeletedFrame(makeHistory([alreadyDeleted, reply]), {
      message_id: TARGET_ID,
      deleted_at: DELETED_AT,
    })!

    expect(updated.items[0]?.deleted_at).toBe(EARLIER_DELETED_AT)
    expect(updated.items[1]?.reply_to).toStrictEqual({
      id: TARGET_ID,
      sender_id: PEER,
      sender_name: "Alice",
      content: "",
      deleted_at: EARLIER_DELETED_AT,
    })
  })
})

describe("useChatWebSocket message_deleted handling", () => {
  it("tombstones the deleted message and empties quoting replies while leaving unrelated replies alone", async () => {
    const { socket, queryClient } = await connect()
    const target = makeMessage({
      id: TARGET_ID,
      content: "delete me",
      attachments: [SAMPLE_ATTACHMENT],
    })
    const quotingReply = makeMessage({
      id: REPLY_ONE_ID,
      sender_id: ME,
      content: "quoting deleted",
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: "Alice",
        content: "delete me",
        deleted_at: null,
      },
    })
    const unrelatedReply = makeMessage({
      id: UNRELATED_REPLY_ID,
      content: "quoting another",
      reply_to: {
        id: OTHER_TARGET_ID,
        sender_id: ME,
        sender_name: "Bob",
        content: "keep this",
        deleted_at: null,
      },
    })
    queryClient.setQueryData<MessagesListResponse>(
      ["messages", ROOM],
      makeHistory([target, quotingReply, unrelatedReply])
    )

    act(() =>
      socket.receive({
        type: "message_deleted",
        chat_id: ROOM,
        message_id: TARGET_ID,
        deleted_at: DELETED_AT,
      })
    )

    const items = queryClient.getQueryData<MessagesListResponse>(["messages", ROOM])!.items
    expect(items[0]).toMatchObject({
      id: TARGET_ID,
      content: "",
      attachments: [],
      deleted_at: DELETED_AT,
    })
    expect(items[1]).toStrictEqual({
      ...quotingReply,
      reply_to: {
        id: TARGET_ID,
        sender_id: PEER,
        sender_name: "Alice",
        content: "",
        deleted_at: DELETED_AT,
      },
    })
    expect(items[2]).toBe(unrelatedReply)
  })
})
