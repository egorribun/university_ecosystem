// Behavioral tests for useChatWebSocket transport, replay recovery, heartbeats, and room admission.
import { act, cleanup, render, renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query"
import { useLayoutEffect, useState, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  logError: vi.fn(),
  parseWsMessage: vi.fn(),
}))

class ScriptedWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static instances: ScriptedWebSocket[] = []

  readonly url: string
  readyState = ScriptedWebSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  autoAcknowledgeHeartbeats = true
  emitCloseEventOnClose = true

  constructor(url: string) {
    this.url = url
    ScriptedWebSocket.instances.push(this)
  }

  send = vi.fn((payload: string) => {
    const frame = JSON.parse(payload) as { type?: unknown; nonce?: unknown }
    if (
      this.autoAcknowledgeHeartbeats &&
      frame.type === "heartbeat_ping" &&
      typeof frame.nonce === "string"
    ) {
      const pong = { type: "heartbeat_pong", nonce: frame.nonce }
      mocks.parseWsMessage.mockReturnValueOnce(pong)
      this.onmessage?.({ data: JSON.stringify(pong) } as MessageEvent)
    }
  })

  close = vi.fn((code = 1000, reason?: string) => {
    this.readyState = ScriptedWebSocket.CLOSED
    if (this.emitCloseEventOnClose) {
      this.onclose?.({ code, reason } as CloseEvent)
    }
  })

  receive(frame: unknown) {
    const prev = mocks.parseWsMessage.getMockImplementation()
    mocks.parseWsMessage.mockImplementation(() => frame)
    try {
      this.onmessage?.({ data: "frame" } as MessageEvent)
    } finally {
      if (prev) mocks.parseWsMessage.mockImplementation(prev)
      else mocks.parseWsMessage.mockReturnValue(null)
    }
  }
}

vi.mock("@/api/client", () => ({ default: { post: mocks.apiPost } }))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))
vi.mock("@/api/schemas/wsMessage", () => ({ parseWsMessage: mocks.parseWsMessage }))

import {
  chatApi,
  type Chat,
  type ChatsListResponse,
  type Message,
  type MessagesListResponse,
} from "@/api/chat"
import { SEND_MESSAGE_MUTATION_KEY } from "@/hooks/sendMessageMutationKey"
import { NOTIFICATIONS_QUERY_KEY } from "@/hooks/useNotifications"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { clearReplayCheckpoints, writeReplayCheckpoint } from "../chatReplayCheckpoints"
import {
  beginMessengerOperation,
  classifyMessengerServerEdit,
  finishMessengerOperation,
  projectMessengerMessages,
  runMessengerOperation,
} from "../messengerProjection"
import {
  applyMessageEditedFrame,
  useChatWebSocket,
  WebSocketProvider,
  type UseChatWebSocketOptions,
} from "../useChatWebSocket"

const CHAT = "chat-a"
const OTHER_CHAT = "chat-b"
const UUID_ROOM = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const OTHER_UUID_ROOM = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
const TICKET = { data: { ticket: "ticket-1", expires_in: 15 } }

type JoinFrame = {
  type?: string
  room?: string
  resume_token?: string
  payload?: { admission_nonce?: string }
}

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))
const sockets = () => ScriptedWebSocket.instances
const lastSocket = () => sockets().at(-1)!

const sentFrames = (socket: ScriptedWebSocket) =>
  socket.send.mock.calls.map(([payload]) => JSON.parse(payload) as Record<string, unknown>)

const sentJoins = (socket: ScriptedWebSocket): JoinFrame[] =>
  socket.send.mock.calls
    .map(([payload]) => JSON.parse(payload) as JoinFrame)
    .filter((frame) => frame.type === "join")

const sentHeartbeats = (socket: ScriptedWebSocket) =>
  socket.send.mock.calls
    .map(([payload]) => JSON.parse(payload) as { type?: string; nonce?: string })
    .filter((frame) => frame.type === "heartbeat_ping")

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "m-1",
    chat_id: CHAT,
    sender_id: "peer",
    content: "hello",
    created_at: "2026-08-25T12:00:00.000Z",
    read_status: false,
    attachments: [],
    ...overrides,
  }
}

function makeChat(overrides: Partial<Chat> = {}): Chat {
  return {
    id: CHAT,
    chat_type: "dm",
    participants: [],
    last_message: undefined,
    unread_count: 0,
    created_at: "2026-08-25T10:00:00.000Z",
    updated_at: "2026-08-25T12:00:00.000Z",
    ...overrides,
  }
}

function setup(initialProps: UseChatWebSocketOptions = {}) {
  const queryClient = new QueryClient()
  const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider>{children}</WebSocketProvider>
    </QueryClientProvider>
  )
  const hook = renderHook((props: UseChatWebSocketOptions) => useChatWebSocket(props), {
    wrapper,
    initialProps: { enabled: true, ...initialProps },
  })
  return { ...hook, queryClient, invalidateQueries }
}

async function connected(initialProps: UseChatWebSocketOptions = {}) {
  const session = setup(initialProps)
  await flush()
  const socket = lastSocket()
  act(() => socket.onopen?.())
  return { ...session, socket }
}

function withVisibilityState(state: DocumentVisibilityState, restore: () => void): () => void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state })
  return restore
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 7, 25, 12) })
  vi.clearAllMocks()
  window.sessionStorage.clear()
  clearReplayCheckpoints("me")
  clearReplayCheckpoints("user-a")
  clearReplayCheckpoints("user-b")
  ScriptedWebSocket.instances = []
  vi.stubGlobal("WebSocket", ScriptedWebSocket)
  vi.spyOn(Math, "random").mockReturnValue(0)
  mocks.apiPost.mockReset().mockResolvedValue(TICKET)
  mocks.parseWsMessage.mockReset().mockReturnValue(null)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  clearReplayCheckpoints("me")
  clearReplayCheckpoints("user-a")
  clearReplayCheckpoints("user-b")
  Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true })
})

describe("pending send echo matching", () => {
  it("accepts a self-authored echo when only a settled send or unrelated pending mutation matches", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "user-a" })

    const settledSend = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: async () => "ok",
    })
    await act(async () => {
      await settledSend.execute({ chatId: CHAT, content: "echo text" })
    })

    const unrelatedPending = queryClient.getMutationCache().build(queryClient, {
      mutationKey: ["unrelated-mutation"],
      mutationFn: () => new Promise(() => undefined),
    })
    void unrelatedPending.execute({ chatId: CHAT, content: "echo text" })
    await flush()

    const incoming = makeMessage({
      id: "self-1",
      chat_id: CHAT,
      sender_id: "user-a",
      content: "echo text",
    })
    act(() => socket.receive({ type: "new_message", chat_id: CHAT, message: incoming }))

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id)
    ).toStrictEqual(["self-1"])
  })

  it("accepts a self-authored echo when another chat has a pending send with the same text", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "user-a" })

    const otherChatPending = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () => new Promise(() => undefined),
    })
    void otherChatPending.execute({ chatId: OTHER_CHAT, content: "shared text" })
    await flush()

    const incoming = makeMessage({
      id: "self-2",
      chat_id: CHAT,
      sender_id: "user-a",
      content: "shared text",
    })
    act(() => socket.receive({ type: "new_message", chat_id: CHAT, message: incoming }))

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id)
    ).toStrictEqual(["self-2"])
  })

  it("reconciles a suppressed self-authored echo when the pending send settles with a different message id", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
      onSuccess: () => {
        queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
          items: [
            makeMessage({
              id: "tab1-photo",
              chat_id: CHAT,
              sender_id: "user-a",
              content: "",
            }),
          ],
          has_more: false,
          next_cursor: null,
        })
      },
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
        stream_seq: 12,
        resume_token: "tok-12",
      })
    )

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id) ??
        []
    ).not.toContain("tab2-photo")

    invalidateQueries.mockClear()
    await act(async () => {
      resolveSend()
      await sendPromise
    })
    await flush()

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "active",
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chats"],
      refetchType: "active",
    })
  })

  it("does not invalidate when a suppressed self-authored echo matches the message id saved by the pending send", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
      onSuccess: () => {
        queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
          items: [
            makeMessage({
              id: "tab1-msg",
              chat_id: CHAT,
              sender_id: "user-a",
              content: "hello",
            }),
          ],
          has_more: false,
          next_cursor: null,
        })
      },
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "hello" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab1-msg",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "hello",
        }),
      })
    )

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id) ??
        []
    ).not.toContain("tab1-msg")

    invalidateQueries.mockClear()
    await act(async () => {
      resolveSend()
      await sendPromise
    })
    await flush()

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id)
    ).toStrictEqual(["tab1-msg"])
    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it("waits until every pending send for the chat settles before reconciling a suppressed echo", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    let resolveFirst!: () => void
    const firstSend = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve
        }),
      onSuccess: () => {
        queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
          items: [
            makeMessage({
              id: "tab1-photo",
              chat_id: CHAT,
              sender_id: "user-a",
              content: "",
            }),
          ],
          has_more: false,
          next_cursor: null,
        })
      },
    })

    let resolveSecond!: () => void
    const secondSend = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSecond = resolve
        }),
    })

    const variableless = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () => new Promise(() => undefined),
    })

    const firstPromise = firstSend.execute({ chatId: CHAT, content: "" })
    const secondPromise = secondSend.execute({ chatId: CHAT, content: "" })
    void variableless.execute(undefined)
    await flush()

    act(() => {
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo-1",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo-2",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    })

    const cachedIds =
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id) ??
      []
    expect(cachedIds).not.toContain("tab2-photo-1")
    expect(cachedIds).not.toContain("tab2-photo-2")

    invalidateQueries.mockClear()
    await act(async () => {
      resolveFirst()
      await firstPromise
    })
    await flush()
    expect(invalidateQueries).not.toHaveBeenCalled()

    await act(async () => {
      resolveSecond()
      await secondPromise
    })
    await flush()
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "active",
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chats"],
      refetchType: "active",
    })
  })

  it("cancels pending echo reconciliation after switching accounts before the old send settles", async () => {
    const { socket, queryClient, invalidateQueries, rerender } = await connected({
      currentUserId: "user-a",
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id) ??
        []
    ).not.toContain("tab2-photo")

    rerender({ enabled: true, currentUserId: "user-b" })
    await flush()

    invalidateQueries.mockClear()
    await act(async () => {
      resolveSend()
      await sendPromise
    })
    await flush()

    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it("reconciles a suppressed echo when the pending send settles and the message cache is still empty", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    expect(queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])).toBeUndefined()

    invalidateQueries.mockClear()
    await act(async () => {
      resolveSend()
      await sendPromise
    })
    await flush()

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "active",
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chats"],
      refetchType: "active",
    })
  })

  it("marks suppressed echo chats stale when unmounting before the pending send settles", async () => {
    const { socket, queryClient, invalidateQueries, unmount } = await connected({
      currentUserId: "user-a",
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    expect(queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])).toBeUndefined()

    invalidateQueries.mockClear()
    unmount()

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "none",
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chats"],
      refetchType: "none",
    })

    invalidateQueries.mockClear()
    await act(async () => {
      resolveSend()
      await sendPromise
    })
    await flush()

    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it("does not invalidate suppressed echoes while transport is disabled", async () => {
    const { socket, queryClient, invalidateQueries, rerender } = await connected({
      currentUserId: "user-a",
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    expect(queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])).toBeUndefined()

    rerender({ enabled: false, currentUserId: "user-a" })
    await flush()

    invalidateQueries.mockClear()
    await act(async () => {
      resolveSend()
      await sendPromise
    })
    await flush()

    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it("re-invalidates after an empty-cache in-flight history request resolves without a suppressed echo", async () => {
    const { socket, queryClient } = await connected({
      currentUserId: "user-a",
    })

    const suppressedMessage = makeMessage({
      id: "tab2-photo",
      chat_id: CHAT,
      sender_id: "user-a",
      content: "",
    })
    const page = (items: Message[]): MessagesListResponse => ({
      items,
      has_more: false,
      next_cursor: null,
    })
    let resolveFirstGet!: (result: MessagesListResponse) => void
    const firstGetPromise = new Promise<MessagesListResponse>((resolve) => {
      resolveFirstGet = resolve
    })
    const fetchHistory = vi
      .fn(async () => page([suppressedMessage]))
      .mockReturnValueOnce(firstGetPromise)

    const observer = new QueryObserver(queryClient, {
      queryKey: ["messages", CHAT],
      queryFn: fetchHistory,
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      await flush()
      expect(fetchHistory).toHaveBeenCalledTimes(1)
      expect(queryClient.getQueryState(["messages", CHAT])?.fetchStatus).toBe("fetching")
      expect(queryClient.getQueryState(["messages", CHAT])?.data).toBeUndefined()

      let rejectSend!: (error: Error) => void
      const send = queryClient.getMutationCache().build(queryClient, {
        mutationKey: SEND_MESSAGE_MUTATION_KEY,
        mutationFn: () =>
          new Promise<void>((_resolve, reject) => {
            rejectSend = reject
          }),
      })
      const sendPromise = send.execute({ chatId: CHAT, content: "" }).catch(() => undefined)
      await flush()

      act(() =>
        socket.receive({
          type: "new_message",
          chat_id: CHAT,
          message: suppressedMessage,
          stream_seq: 12,
          resume_token: "tok-12",
        })
      )
      expect(queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])).toBeUndefined()

      await act(async () => {
        rejectSend(new Error("send failed"))
        await sendPromise
      })
      await flush()

      expect(fetchHistory).toHaveBeenCalledTimes(1)

      await act(async () => {
        resolveFirstGet(page([]))
        await firstGetPromise
      })
      await flush()

      expect(fetchHistory).toHaveBeenCalledTimes(2)
      expect(
        queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id)
      ).toStrictEqual(["tab2-photo"])
    } finally {
      unsubscribe()
    }
  })

  it("does not actively refetch suppressed echoes when sign-out invalidates the session epoch and clears the cache", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () => new Promise<void>(() => undefined),
    })
    void send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    invalidateQueries.mockClear()
    await act(async () => {
      invalidateSessionEpoch()
      queryClient.clear()
    })

    expect(invalidateQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ refetchType: "active" })
    )
  })

  it("does not actively refetch suppressed echoes when a send settles after session epoch invalidation", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    invalidateQueries.mockClear()
    await act(async () => {
      invalidateSessionEpoch()
      resolveSend()
      await sendPromise
    })
    await flush()

    expect(invalidateQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ refetchType: "active" })
    )
  })

  it("actively refetches a suppressed echo recorded after session epoch invalidation for the same account", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    await act(async () => {
      invalidateSessionEpoch()
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    invalidateQueries.mockClear()
    await act(async () => {
      resolveSend()
      await sendPromise
    })
    await flush()

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "active",
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chats"],
      refetchType: "active",
    })
  })

  it("does not actively refetch when the session epoch invalidates before the scheduled suppressed echo recovery runs", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    invalidateQueries.mockClear()
    await act(async () => {
      resolveSend()
      await sendPromise
    })
    await act(async () => {
      invalidateSessionEpoch()
    })
    await flush()

    expect(invalidateQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ refetchType: "active" })
    )
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "none",
    })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["chats"], refetchType: "none" })
  })

  it("refetches a second suppressed echo at once, without waiting for the cooldown", async () => {
    const { socket, queryClient, invalidateQueries } = await connected({
      currentUserId: "user-a",
    })

    for (const [index, id] of ["tab2-first", "tab2-second"].entries()) {
      let resolveSend!: () => void
      const send = queryClient.getMutationCache().build(queryClient, {
        mutationKey: SEND_MESSAGE_MUTATION_KEY,
        mutationFn: () =>
          new Promise<void>((resolve) => {
            resolveSend = resolve
          }),
      })
      const sendPromise = send.execute({ chatId: CHAT, content: "" })
      await flush()
      act(() =>
        socket.receive({
          type: "new_message",
          chat_id: CHAT,
          message: makeMessage({ id, chat_id: CHAT, sender_id: "user-a", content: "" }),
          stream_seq: 12 + index,
          resume_token: `tok-${12 + index}`,
        })
      )

      invalidateQueries.mockClear()
      await act(async () => {
        resolveSend()
        await sendPromise
      })
      await flush()

      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["messages", CHAT],
        refetchType: "active",
      })
    }
  })

  it("marks suppressed echoes stale without an active refetch during the unmount layout cleanup window", async () => {
    const queryClient = new QueryClient()
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () => new Promise<void>(() => undefined),
    })
    const onSiblingUnmount = () => {
      queryClient.getMutationCache().remove(send)
      queryClient.getMutationCache().notify({
        type: "updated",
        mutation: send,
        action: { type: "success", data: undefined },
      })
    }

    function Host() {
      useChatWebSocket({ enabled: true, currentUserId: "user-a" })
      return null
    }

    function Sibling({ onUnmount }: { onUnmount: () => void }) {
      useLayoutEffect(() => () => onUnmount(), [onUnmount])
      return null
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <Host />
          <Sibling onUnmount={onSiblingUnmount} />
        </WebSocketProvider>
      </QueryClientProvider>
    )
    await flush()
    const socket = lastSocket()
    act(() => socket.onopen?.())

    void send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )

    invalidateQueries.mockClear()
    view.unmount()

    expect(invalidateQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ refetchType: "active" })
    )
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "none",
    })
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chats"],
      refetchType: "none",
    })
  })

  it("marks suppressed echo chats stale when disabled and does not refetch them later after re-enabling", async () => {
    const { socket, queryClient, result, invalidateQueries, rerender } = await connected({
      currentUserId: "user-a",
    })

    act(() => result.current.sendJoin(OTHER_CHAT))
    queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
      items: [],
      has_more: false,
      next_cursor: null,
    })

    let resolveSend!: () => void
    const send = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    })
    const sendPromise = send.execute({ chatId: CHAT, content: "" })
    await flush()

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "tab2-photo",
          chat_id: CHAT,
          sender_id: "user-a",
          content: "",
        }),
      })
    )
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id) ??
        []
    ).not.toContain("tab2-photo")

    invalidateQueries.mockClear()
    rerender({ enabled: false, currentUserId: "user-a" })
    await flush()

    expect(queryClient.getQueryState(["messages", CHAT])?.isInvalidated).toBe(true)
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "none",
    })

    await act(async () => {
      resolveSend()
      await sendPromise
    })

    rerender({ enabled: true, currentUserId: "user-a" })
    await flush()

    invalidateQueries.mockClear()
    const unrelated = queryClient.getMutationCache().build(queryClient, {
      mutationKey: ["unrelated-mutation"],
      mutationFn: async () => "ok",
    })
    await act(async () => {
      await unrelated.execute(undefined)
    })

    expect(invalidateQueries).not.toHaveBeenCalled()
  })
})

describe("pending send without variables", () => {
  it("still shows a self-authored echo, whatever the chat is called", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "user-a" })
    const variableless = queryClient.getMutationCache().build(queryClient, {
      mutationKey: SEND_MESSAGE_MUTATION_KEY,
      mutationFn: () => new Promise(() => undefined),
    })
    void variableless.execute(undefined)
    await flush()

    for (const chatId of [CHAT, "undefined"]) {
      const echo = makeMessage({
        id: `echo-in-${chatId}`,
        chat_id: chatId,
        sender_id: "user-a",
        content: "echo text",
      })
      act(() => socket.receive({ type: "new_message", chat_id: chatId, message: echo }))

      expect(
        queryClient.getQueryData<MessagesListResponse>(["messages", chatId])?.items.map((m) => m.id)
      ).toStrictEqual([echo.id])
    }
  })
})

describe("read receipts and edit timestamp ordering", () => {
  it("marks DM messages read even when an earlier chat in the list is a group chat", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [
        makeChat({ id: OTHER_CHAT, chat_type: "group" }),
        makeChat({ id: CHAT, chat_type: "dm" }),
      ],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
      items: [makeMessage({ id: "mine-1", sender_id: "me", read_status: false })],
      has_more: false,
      next_cursor: null,
    })

    act(() =>
      socket.receive({
        type: "read",
        chat_id: CHAT,
        user_id: "peer",
        read_at: "2026-08-25T12:05:00.000Z",
      })
    )

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items[0]
    ).toMatchObject({
      id: "mine-1",
      read_status: true,
      read_at: "2026-08-25T12:05:00.000Z",
    })
  })

  it("rejects an unreadable incoming edit timestamp even when the cached timestamp is also unreadable", () => {
    const cached: MessagesListResponse = {
      items: [makeMessage({ id: "m-1", content: "keep me", edited_at: "not-a-date" })],
      has_more: false,
      next_cursor: null,
    }

    const updated = applyMessageEditedFrame(cached, {
      message_id: "m-1",
      content: "corrupted",
      edited_at: "also-not-a-date",
    })

    expect(updated?.items[0]).toMatchObject({
      content: "keep me",
      edited_at: "not-a-date",
    })
  })

  it("applies an incoming edit whose timestamp equals the cached edit timestamp", () => {
    const stamp = "2026-08-25T12:00:00.000Z"
    const cached: MessagesListResponse = {
      items: [makeMessage({ id: "m-1", content: "before", edited_at: stamp })],
      has_more: false,
      next_cursor: null,
    }

    const updated = applyMessageEditedFrame(cached, {
      message_id: "m-1",
      content: "after",
      edited_at: stamp,
    })

    expect(updated?.items[0]).toMatchObject({
      content: "after",
      edited_at: stamp,
    })
  })

  it("clears unread_count and invalidates notifications on a self-echo read frame without marking peer messages read", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    const peerMessage = makeMessage({
      id: "peer-1",
      chat_id: "chat-1",
      sender_id: "peer",
      read_status: false,
    })
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [
        makeChat({ id: "chat-1", chat_type: "dm", unread_count: 3 }),
        makeChat({ id: OTHER_CHAT, chat_type: "dm", unread_count: 5 }),
      ],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData<MessagesListResponse>(["messages", "chat-1"], {
      items: [peerMessage],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, { items: [] })
    queryClient.setQueryData(["unrelated-cache"], { ok: true })

    act(() =>
      socket.receive({
        type: "read",
        chat_id: "chat-1",
        user_id: "me",
        read_at: "2026-08-25T12:05:00.000Z",
      })
    )

    const chats = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items
    expect(chats.find((chat) => chat.id === "chat-1")?.unread_count).toBe(0)
    expect(chats.find((chat) => chat.id === OTHER_CHAT)?.unread_count).toBe(5)
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", "chat-1"])?.items[0]
    ).toMatchObject({ id: "peer-1", read_status: false })
    expect(queryClient.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["unrelated-cache"])?.isInvalidated).toBe(false)
  })

  it("invalidates notifications on a non-self new_message frame but not on a self-authored one", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, { items: [] })
    queryClient.setQueryData(["unrelated-cache"], { ok: true })

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "self-msg-1",
          chat_id: CHAT,
          sender_id: "me",
          created_at: "2026-08-25T12:00:00.000Z",
        }),
      })
    )

    expect(queryClient.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(false)

    act(() =>
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "peer-msg-1",
          chat_id: CHAT,
          sender_id: "peer",
          created_at: "2026-08-25T12:00:01.000Z",
        }),
      })
    )

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items.map((m) => m.id)
    ).toStrictEqual(["self-msg-1", "peer-msg-1"])
    expect(queryClient.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["unrelated-cache"])?.isInvalidated).toBe(false)
  })

  it("coalesces synchronous non-self new_message notification invalidations and refreshes after microtask flush", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    act(() => {
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "burst-1",
          chat_id: CHAT,
          sender_id: "peer",
          created_at: "2026-08-25T12:00:01.000Z",
        }),
      })
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "burst-2",
          chat_id: CHAT,
          sender_id: "peer",
          created_at: "2026-08-25T12:00:02.000Z",
        }),
      })
    })

    const notificationCallsAfterBurst = invalidateSpy.mock.calls.filter(
      ([filters]) =>
        Array.isArray(filters?.queryKey) &&
        filters.queryKey[0] === NOTIFICATIONS_QUERY_KEY[0] &&
        filters.queryKey[1] === NOTIFICATIONS_QUERY_KEY[1]
    )
    expect(notificationCallsAfterBurst).toHaveLength(1)

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      socket.receive({
        type: "new_message",
        chat_id: CHAT,
        message: makeMessage({
          id: "burst-3",
          chat_id: CHAT,
          sender_id: "peer",
          created_at: "2026-08-25T12:00:03.000Z",
        }),
      })
    })

    const notificationCallsAfterFlush = invalidateSpy.mock.calls.filter(
      ([filters]) =>
        Array.isArray(filters?.queryKey) &&
        filters.queryKey[0] === NOTIFICATIONS_QUERY_KEY[0] &&
        filters.queryKey[1] === NOTIFICATIONS_QUERY_KEY[1]
    )
    expect(notificationCallsAfterFlush).toHaveLength(2)
  })

  it("keeps unread_count on a delayed self-echo read older than last_message and zeroes it once caught up", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    const latestMessage = makeMessage({
      id: "peer-newer",
      chat_id: "chat-1",
      sender_id: "peer",
      created_at: "2026-12-01T12:00:00.123600Z",
    })
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [
        makeChat({ id: "chat-1", chat_type: "dm", unread_count: 2, last_message: latestMessage }),
      ],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, { items: [] })

    act(() =>
      socket.receive({
        type: "read",
        chat_id: "chat-1",
        user_id: "me",
        read_at: "2026-12-01T12:00:00.123400Z",
      })
    )

    expect(queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.unread_count).toBe(2)
    expect(queryClient.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(true)

    act(() =>
      socket.receive({
        type: "read",
        chat_id: "chat-1",
        user_id: "me",
        read_at: "2026-12-01T12:00:00.123600Z",
      })
    )

    expect(queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.unread_count).toBe(0)
  })

  it("orders message_edited frames by microseconds within the same millisecond", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    const initialMessage = makeMessage({
      id: "m-micro",
      content: "initial",
      edited_at: "2026-12-01T12:00:00.123400Z",
    })
    queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
      items: [initialMessage],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [makeChat({ id: CHAT, last_message: initialMessage })],
      has_more: false,
      next_cursor: null,
    })

    act(() =>
      socket.receive({
        type: "message_edited",
        chat_id: CHAT,
        message_id: "m-micro",
        content: "newer",
        edited_at: "2026-12-01T12:00:00.123600Z",
      })
    )

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items[0]
    ).toMatchObject({
      content: "newer",
      edited_at: "2026-12-01T12:00:00.123600Z",
    })
    expect(
      queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.last_message
    ).toMatchObject({
      content: "newer",
      edited_at: "2026-12-01T12:00:00.123600Z",
    })

    act(() =>
      socket.receive({
        type: "message_edited",
        chat_id: CHAT,
        message_id: "m-micro",
        content: "stale",
        edited_at: "2026-12-01T12:00:00.123200Z",
      })
    )

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items[0]
    ).toMatchObject({
      content: "newer",
      edited_at: "2026-12-01T12:00:00.123600Z",
    })
    expect(
      queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.last_message
    ).toMatchObject({
      content: "newer",
      edited_at: "2026-12-01T12:00:00.123600Z",
    })
  })
})

describe("room admission render gating and lifecycle", () => {
  it("clears pending admission on the first commit when enabled becomes false", async () => {
    const queryClient = new QueryClient()
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
    let sendJoinRef: ((room: string) => void) | null = null

    function Host({ enabled }: { enabled: boolean }) {
      const ws = useChatWebSocket({ enabled, currentUserId: "user-a" })
      useLayoutEffect(() => {
        sendJoinRef = ws.sendJoin
      })
      return null
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <Host enabled={true} />
        </WebSocketProvider>
      </QueryClientProvider>
    )
    await flush()
    const socket1 = lastSocket()
    act(() => socket1.onopen?.())
    act(() => sendJoinRef?.(UUID_ROOM))
    const join1 = sentJoins(socket1)[0]!
    act(() =>
      socket1.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: join1.payload!.admission_nonce,
      })
    )
    expect(invalidateQueries).toHaveBeenCalledTimes(1)
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", UUID_ROOM],
      refetchType: "active",
    })

    act(() => sendJoinRef?.(UUID_ROOM))
    const join2 = sentJoins(socket1)[1]!
    invalidateQueries.mockClear()
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <Host enabled={false} />
        </WebSocketProvider>
      </QueryClientProvider>
    )
    act(() =>
      socket1.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: join2.payload!.admission_nonce,
      })
    )
    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it("clears pending admission on account switch and does not revive it on a synchronous switch back", async () => {
    const queryClient = new QueryClient()
    const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries")
    let sendJoinRef: ((room: string) => void) | null = null
    let triggerBounce: (() => void) | null = null

    function Host() {
      const [userId, setUserId] = useState("user-a")
      const [bouncing, setBouncing] = useState(false)
      const ws = useChatWebSocket({ enabled: true, currentUserId: userId })
      useLayoutEffect(() => {
        sendJoinRef = ws.sendJoin
        triggerBounce = () => {
          setBouncing(true)
          setUserId("user-b")
        }
        if (bouncing && userId === "user-b") {
          setBouncing(false)
          setUserId("user-a")
        }
      }, [ws.sendJoin, bouncing, userId])
      return null
    }

    render(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <Host />
        </WebSocketProvider>
      </QueryClientProvider>
    )
    await flush()
    const socket = lastSocket()
    act(() => socket.onopen?.())
    act(() => sendJoinRef?.(UUID_ROOM))
    const join = sentJoins(socket)[0]!
    act(() =>
      socket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: join.payload!.admission_nonce,
      })
    )
    expect(invalidateQueries).toHaveBeenCalledTimes(1)
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", UUID_ROOM],
      refetchType: "active",
    })

    act(() => sendJoinRef?.(UUID_ROOM))
    const pendingJoin = sentJoins(socket)[1]!
    invalidateQueries.mockClear()
    act(() => triggerBounce?.())
    act(() =>
      socket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: pendingJoin.payload!.admission_nonce,
      })
    )
    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it("clears admission on offline disconnect and socket close", async () => {
    const session = await connected({ currentUserId: "user-a" })
    act(() => session.result.current.sendJoin(UUID_ROOM))
    const first = sentJoins(session.socket)[0]!
    act(() =>
      session.socket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: first.payload!.admission_nonce,
      })
    )
    expect(session.invalidateQueries).toHaveBeenCalledTimes(1)
    expect(session.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", UUID_ROOM],
      refetchType: "active",
    })

    act(() => session.result.current.sendJoin(UUID_ROOM))
    const pendingOffline = sentJoins(session.socket)[1]!
    session.invalidateQueries.mockClear()
    act(() => window.dispatchEvent(new Event("offline")))
    act(() =>
      session.socket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: pendingOffline.payload!.admission_nonce,
      })
    )
    expect(session.invalidateQueries).not.toHaveBeenCalled()

    act(() => window.dispatchEvent(new Event("online")))
    await flush()
    const secondSocket = lastSocket()
    act(() => secondSocket.onopen?.())
    const second = sentJoins(secondSocket)[0]!
    session.invalidateQueries.mockClear()
    act(() =>
      secondSocket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: second.payload!.admission_nonce,
      })
    )
    expect(session.invalidateQueries).toHaveBeenCalledTimes(1)
    expect(session.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", UUID_ROOM],
      refetchType: "active",
    })

    act(() => session.result.current.sendJoin(UUID_ROOM))
    const pendingClose = sentJoins(secondSocket)[1]!
    session.invalidateQueries.mockClear()
    act(() => secondSocket.close(1000))
    act(() =>
      secondSocket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: pendingClose.payload!.admission_nonce,
      })
    )
    expect(session.invalidateQueries).not.toHaveBeenCalled()
  })

  it("omits admission nonces for room identifiers with extra prefixes or suffixes around a UUID", async () => {
    const { result, socket } = await connected({ currentUserId: "user-a" })

    act(() => {
      result.current.sendJoin(`prefix-${UUID_ROOM}`)
      result.current.sendJoin(`${UUID_ROOM}-suffix`)
    })

    expect(sentJoins(socket)).toStrictEqual([
      { type: "join", room: `prefix-${UUID_ROOM}` },
      { type: "join", room: `${UUID_ROOM}-suffix` },
    ])
  })

  it("does not send a join if the active room is left during nonce generation", async () => {
    const session = await connected({ currentUserId: "user-a" })
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementationOnce((array) => {
      session.result.current.sendLeave(UUID_ROOM)
      return array
    })

    act(() => session.result.current.sendJoin(UUID_ROOM))

    expect(sentJoins(session.socket)).toStrictEqual([])
    expect(sentFrames(session.socket)).toStrictEqual([{ type: "leave", room: UUID_ROOM }])
  })

  it("ignores a room_admitted frame delivered synchronously during WebSocket.send before send completes", async () => {
    const session = await connected({ currentUserId: "user-a" })
    session.socket.send.mockImplementationOnce((payload: string) => {
      const frame = JSON.parse(payload) as JoinFrame
      session.socket.receive({
        type: "room_admitted",
        room: frame.room,
        nonce: frame.payload!.admission_nonce,
      })
      throw new Error("socket send failed after re-entrant frame")
    })

    act(() => session.result.current.sendJoin(UUID_ROOM))

    expect(session.invalidateQueries).not.toHaveBeenCalled()
  })

  it("keeps a replacement admission attempt created while an earlier send throws", async () => {
    const session = await connected({ currentUserId: "user-a" })
    session.socket.send.mockImplementationOnce(() => {
      session.result.current.sendJoin(UUID_ROOM)
      throw new Error("outer send failed")
    })

    act(() => session.result.current.sendJoin(UUID_ROOM))
    const joins = sentJoins(session.socket)
    expect(joins).toHaveLength(2)
    const replacementNonce = joins[1]!.payload!.admission_nonce

    act(() =>
      session.socket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: replacementNonce,
      })
    )

    expect(session.invalidateQueries).toHaveBeenCalledTimes(1)
    expect(session.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", UUID_ROOM],
      refetchType: "active",
    })
  })

  it("rejects room_admitted on a replacement socket when the pending attempt belongs to an earlier closed socket", async () => {
    const session = await connected({ currentUserId: "user-a" })
    act(() => session.result.current.sendJoin(UUID_ROOM))
    const firstNonce = sentJoins(session.socket)[0]!.payload!.admission_nonce

    session.socket.readyState = ScriptedWebSocket.CLOSED
    act(() => window.dispatchEvent(new Event("online")))
    await flush()
    expect(sockets()).toHaveLength(2)
    const replacement = lastSocket()

    act(() =>
      replacement.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce: firstNonce,
      })
    )

    expect(session.invalidateQueries).not.toHaveBeenCalled()
  })

  it("rejects room_admitted when the active room changed while the socket was no longer open", async () => {
    const session = await connected({ currentUserId: "user-a" })
    act(() => session.result.current.sendJoin(UUID_ROOM))
    const nonce = sentJoins(session.socket)[0]!.payload!.admission_nonce

    session.socket.readyState = ScriptedWebSocket.CLOSED
    act(() => session.result.current.sendJoin(OTHER_UUID_ROOM))
    act(() =>
      session.socket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce,
      })
    )

    expect(session.invalidateQueries).not.toHaveBeenCalled()
  })

  it("rejects room_admitted and skips history resync if the session identity rotated before confirmation", async () => {
    const session = await connected({ currentUserId: "user-a" })
    session.queryClient.setQueryData<MessagesListResponse>(["messages", UUID_ROOM], {
      items: [makeMessage({ id: "m-1", chat_id: UUID_ROOM })],
      has_more: false,
      next_cursor: null,
    })
    act(() => session.result.current.sendJoin(UUID_ROOM))
    const nonce = sentJoins(session.socket)[0]!.payload!.admission_nonce

    await act(async () => {
      invalidateSessionEpoch()
    })
    act(() =>
      session.socket.receive({
        type: "room_admitted",
        room: UUID_ROOM,
        nonce,
      })
    )

    expect(session.invalidateQueries).not.toHaveBeenCalled()
    expect(session.queryClient.getQueryState(["messages", UUID_ROOM])?.isInvalidated).toBe(false)
  })
})

describe("replay REST recovery timers and cleanup", () => {
  const triggerRefresh = (socket: ScriptedWebSocket) =>
    act(() =>
      socket.receive({
        type: "replay_checkpoint",
        chat_id: CHAT,
        refresh_required: true,
      })
    )

  it("removes idle room recovery state at cooldown expiry so a backwards clock shift does not delay the next refresh", async () => {
    const startedAt = Date.now()
    const session = await connected({ currentUserId: "user-a" })

    triggerRefresh(session.socket)
    await flush()
    expect(session.invalidateQueries).toHaveBeenCalledTimes(2)

    await act(() => vi.advanceTimersByTimeAsync(60_000))
    vi.setSystemTime(startedAt)

    triggerRefresh(session.socket)
    await flush()
    expect(session.invalidateQueries).toHaveBeenCalledTimes(4)
  })

  it("waits for an in-flight recovery refresh to finish before scheduling a trailing refresh", async () => {
    const session = await connected({ currentUserId: "user-a" })
    let resolveRefresh!: () => void
    session.invalidateQueries.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve
        })
    )

    triggerRefresh(session.socket)
    await flush()
    expect(session.invalidateQueries).toHaveBeenCalledTimes(2)

    triggerRefresh(session.socket)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(session.invalidateQueries).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolveRefresh()
    })
    await flush()
    expect(session.invalidateQueries).toHaveBeenCalledTimes(4)
  })

  it("marks pending recovery stale without running active refreshes after unmount", async () => {
    const session = await connected({ currentUserId: "user-a" })

    triggerRefresh(session.socket)
    await flush()
    session.invalidateQueries.mockClear()
    triggerRefresh(session.socket)

    session.unmount()
    expect(session.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", CHAT],
      refetchType: "none",
    })
    expect(session.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["chats"],
      refetchType: "none",
    })

    session.invalidateQueries.mockClear()
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(session.invalidateQueries).not.toHaveBeenCalled()
  })
})

describe("account switch isolation and stale reconnect closures", () => {
  it("resets outgoing typing rate limits when switching accounts", async () => {
    const sendTyping = vi.spyOn(chatApi, "sendTyping").mockResolvedValue(undefined)
    const session = await connected({ currentUserId: "user-a" })

    act(() => session.result.current.sendTyping(CHAT))
    expect(sendTyping).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(100)
    session.rerender({ enabled: true, currentUserId: "user-b" })
    await flush()

    act(() => session.result.current.sendTyping(CHAT))
    expect(sendTyping).toHaveBeenCalledTimes(2)
  })
})

describe("ticket fetch failures and bounded exponential retry", () => {
  it("stays silent and schedules no retry when a timed-out ticket rejects after disconnect", async () => {
    let rejectTicket!: (reason: unknown) => void
    mocks.apiPost.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectTicket = reject
      })
    )
    setup({ currentUserId: "user-a" })
    await flush()

    await act(() => vi.advanceTimersByTimeAsync(5_000))
    act(() => window.dispatchEvent(new Event("offline")))
    rejectTicket({ response: { status: 503 } })
    await flush()

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
  })

  it("treats a null ticket rejection as a transient error and retries", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    mocks.apiPost.mockRejectedValueOnce(null).mockResolvedValueOnce(TICKET)

    setup({ currentUserId: "user-a" })
    await flush()
    expect(mocks.logError).toHaveBeenCalledWith(
      "[WebSocket] Ticket fetch failed; will retry.",
      null
    )
    expect(sockets()).toHaveLength(0)

    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(mocks.apiPost).toHaveBeenCalledTimes(2)
    expect(sockets()).toHaveLength(1)
  })

  it("backs off exponentially on transient ticket failures and keeps retrying at the longest delay", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    mocks.apiPost.mockRejectedValue({ response: { status: 503 } })

    setup({ currentUserId: "user-a" })
    await flush()
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)

    const delays = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 15_000]
    for (const [index, delay] of delays.entries()) {
      await act(() => vi.advanceTimersByTimeAsync(delay - 1))
      expect(mocks.apiPost).toHaveBeenCalledTimes(index + 1)
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(mocks.apiPost).toHaveBeenCalledTimes(index + 2)
    }

    for (let extraCall = 12; extraCall <= 13; extraCall += 1) {
      await act(() => vi.advanceTimersByTimeAsync(14_999))
      expect(mocks.apiPost).toHaveBeenCalledTimes(extraCall - 1)
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(mocks.apiPost).toHaveBeenCalledTimes(extraCall)
    }

    expect(mocks.logError).not.toHaveBeenCalledWith(
      "[WebSocket] Ticket retry limit reached.",
      expect.anything()
    )
    expect(sockets()).toHaveLength(0)
  })
})

describe("heartbeat timers, visibility pausing, and stability window", () => {
  it("ignores visibility changes after disconnect", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
    const restore = () => {
      if (original) Object.defineProperty(document, "visibilityState", original)
      else Reflect.deleteProperty(document, "visibilityState")
    }
    try {
      const session = await connected()
      act(() => window.dispatchEvent(new Event("offline")))

      withVisibilityState("visible", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(sentHeartbeats(session.socket)).toHaveLength(0)
    } finally {
      restore()
    }
  })

  it("sends no heartbeats while opening in an already hidden document", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
    const restore = withVisibilityState("hidden", () => {
      if (original) Object.defineProperty(document, "visibilityState", original)
      else Reflect.deleteProperty(document, "visibilityState")
    })
    try {
      const session = await connected()
      await act(() => vi.advanceTimersByTimeAsync(60_000))
      expect(sentHeartbeats(session.socket)).toHaveLength(0)
    } finally {
      restore()
    }
  })

  it("defers starting the heartbeat interval until a socket opened while hidden becomes visible", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
    const restore = withVisibilityState("hidden", () => {
      if (original) Object.defineProperty(document, "visibilityState", original)
      else Reflect.deleteProperty(document, "visibilityState")
    })
    try {
      const session = await connected()

      await act(() => vi.advanceTimersByTimeAsync(20_000))
      expect(sentHeartbeats(session.socket)).toHaveLength(0)

      withVisibilityState("visible", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(sentHeartbeats(session.socket)).toHaveLength(1)

      await act(() => vi.advanceTimersByTimeAsync(10_000))
      expect(sentHeartbeats(session.socket)).toHaveLength(1)

      await act(() => vi.advanceTimersByTimeAsync(20_000))
      expect(sentHeartbeats(session.socket)).toHaveLength(2)
    } finally {
      restore()
    }
  })

  it("pauses heartbeats when hidden without closing for missed ACK and sends a fresh ping upon quick resume", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
    const restore = () => {
      if (original) Object.defineProperty(document, "visibilityState", original)
      else Reflect.deleteProperty(document, "visibilityState")
    }
    try {
      const session = await connected()
      session.socket.autoAcknowledgeHeartbeats = false

      await act(() => vi.advanceTimersByTimeAsync(30_000))
      expect(sentHeartbeats(session.socket)).toHaveLength(1)

      withVisibilityState("hidden", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))

      await act(() => vi.advanceTimersByTimeAsync(15_000))
      expect(session.socket.close).not.toHaveBeenCalled()
      expect(sentHeartbeats(session.socket)).toHaveLength(1)

      withVisibilityState("visible", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(sentHeartbeats(session.socket)).toHaveLength(2)
    } finally {
      restore()
    }
  })

  it("cancels an in-flight heartbeat immediately when hidden so a prompt return sends a fresh ping with a full ACK window", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
    const restore = () => {
      if (original) Object.defineProperty(document, "visibilityState", original)
      else Reflect.deleteProperty(document, "visibilityState")
    }
    try {
      const session = await connected()
      session.socket.autoAcknowledgeHeartbeats = false

      await act(() => vi.advanceTimersByTimeAsync(30_000))
      expect(sentHeartbeats(session.socket)).toHaveLength(1)

      await act(() => vi.advanceTimersByTimeAsync(1_000))
      withVisibilityState("hidden", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))

      await act(() => vi.advanceTimersByTimeAsync(1_000))
      withVisibilityState("visible", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(sentHeartbeats(session.socket)).toHaveLength(2)

      await act(() => vi.advanceTimersByTimeAsync(9_000))
      expect(session.socket.close).not.toHaveBeenCalled()
      expect(session.result.current.isConnected).toBe(true)

      await act(() => vi.advanceTimersByTimeAsync(1_000))
      expect(session.socket.close).toHaveBeenCalledExactlyOnceWith(4000, "heartbeat_timeout")
    } finally {
      restore()
    }
  })

  it("keeps the connection open past the ACK window after receiving a matching heartbeat pong", async () => {
    const session = await connected()
    session.socket.autoAcknowledgeHeartbeats = false

    await act(() => vi.advanceTimersByTimeAsync(30_000))
    const ping = sentHeartbeats(session.socket)[0]!

    act(() => session.socket.receive({ type: "heartbeat_pong", nonce: ping.nonce }))
    await act(() => vi.advanceTimersByTimeAsync(15_000))

    expect(session.socket.close).not.toHaveBeenCalled()
    expect(session.result.current.isConnected).toBe(true)
  })

  it("retires an acknowledged heartbeat's timeout so it cannot expire a subsequent heartbeat prematurely", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
    const restore = () => {
      if (original) Object.defineProperty(document, "visibilityState", original)
      else Reflect.deleteProperty(document, "visibilityState")
    }
    try {
      vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((array) => {
        if (!(array instanceof Uint8Array)) throw new Error("unexpected typed array")
        array.fill(0xaa)
        return array
      })
      const session = await connected()
      session.socket.autoAcknowledgeHeartbeats = false

      await act(() => vi.advanceTimersByTimeAsync(30_000))
      const firstPing = sentHeartbeats(session.socket)[0]!
      await act(() => vi.advanceTimersByTimeAsync(1_000))
      act(() => session.socket.receive({ type: "heartbeat_pong", nonce: firstPing.nonce }))

      await act(() => vi.advanceTimersByTimeAsync(4_000))
      withVisibilityState("hidden", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      withVisibilityState("visible", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      expect(sentHeartbeats(session.socket)).toHaveLength(2)

      await act(() => vi.advanceTimersByTimeAsync(5_000))
      expect(session.socket.close).not.toHaveBeenCalled()
      expect(session.result.current.isConnected).toBe(true)

      await act(() => vi.advanceTimersByTimeAsync(5_000))
      expect(session.socket.close).toHaveBeenCalledExactlyOnceWith(4000, "heartbeat_timeout")
    } finally {
      restore()
    }
  })

  it("does not reset reconnect backoff when a matching pong arrives before the 30-second stability window", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
    const restore = () => {
      if (original) Object.defineProperty(document, "visibilityState", original)
      else Reflect.deleteProperty(document, "visibilityState")
    }
    try {
      vi.spyOn(Math, "random").mockReturnValue(0.5)
      const session = await connected({ currentUserId: "user-a" })

      act(() => session.socket.close(1006))
      await act(() => vi.advanceTimersByTimeAsync(500))
      expect(sockets()).toHaveLength(2)

      const secondSocket = lastSocket()
      secondSocket.autoAcknowledgeHeartbeats = false
      act(() => secondSocket.onopen?.())

      await act(() => vi.advanceTimersByTimeAsync(29_999))
      withVisibilityState("hidden", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))
      withVisibilityState("visible", restore)
      act(() => document.dispatchEvent(new Event("visibilitychange")))

      const ping = sentHeartbeats(secondSocket)[0]!
      act(() => secondSocket.receive({ type: "heartbeat_pong", nonce: ping.nonce }))

      act(() => secondSocket.close(1006))
      await act(() => vi.advanceTimersByTimeAsync(999))
      expect(sockets()).toHaveLength(2)
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(sockets()).toHaveLength(3)
    } finally {
      restore()
    }
  })
})

describe("replay join retry, invalidation, and rejection debt", () => {
  it("ignores rate-limited rejection for an inactive room even when that room has a stored checkpoint", async () => {
    const { socket, result } = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", CHAT, 3, "t3", CHAT)
    writeReplayCheckpoint("me", OTHER_CHAT, 5, "t5", CHAT)

    act(() => result.current.sendJoin(CHAT))
    act(() => socket.receive({ type: "error", code: "replay_join_rate_limited", room: CHAT }))
    act(() => socket.receive({ type: "error", code: "replay_join_rate_limited", room: OTHER_CHAT }))

    await act(() => vi.advanceTimersByTimeAsync(1_050))

    expect(sentJoins(socket)).toStrictEqual([
      { type: "join", room: CHAT, resume_token: "t3" },
      { type: "join", room: CHAT, resume_token: "t3" },
    ])
  })

  it("cancels an earlier room's pending replay retry timer when another room is rejected", async () => {
    const { socket, result } = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", CHAT, 3, "t3", CHAT)
    writeReplayCheckpoint("me", OTHER_CHAT, 5, "t5", CHAT)

    act(() => result.current.sendJoin(CHAT))
    act(() => socket.receive({ type: "error", code: "replay_join_rate_limited", room: CHAT }))

    await act(() => vi.advanceTimersByTimeAsync(500))
    act(() => result.current.sendJoin(OTHER_CHAT))
    act(() => socket.receive({ type: "error", code: "replay_join_rate_limited", room: OTHER_CHAT }))

    await act(() => vi.advanceTimersByTimeAsync(100))
    act(() => result.current.sendJoin(CHAT))

    await act(() => vi.advanceTimersByTimeAsync(450))
    expect(sentJoins(socket)).toStrictEqual([
      { type: "join", room: CHAT, resume_token: "t3" },
      { type: "join", room: OTHER_CHAT, resume_token: "t5" },
      { type: "join", room: CHAT, resume_token: "t3" },
    ])
  })

  it("does not clear a newly admitted room when an earlier room's replay retry timer fires", async () => {
    const session = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", UUID_ROOM, 3, "t3", UUID_ROOM)

    act(() => session.result.current.sendJoin(UUID_ROOM))
    act(() =>
      session.socket.receive({
        type: "error",
        code: "replay_join_rate_limited",
        room: UUID_ROOM,
      })
    )

    act(() => session.result.current.sendJoin(OTHER_UUID_ROOM))
    const otherJoin = sentJoins(session.socket)[1]!
    session.invalidateQueries.mockClear()
    act(() =>
      session.socket.receive({
        type: "room_admitted",
        room: OTHER_UUID_ROOM,
        nonce: otherJoin.payload!.admission_nonce,
      })
    )
    expect(session.invalidateQueries).toHaveBeenCalledTimes(1)
    expect(session.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", OTHER_UUID_ROOM],
      refetchType: "active",
    })

    await act(() => vi.advanceTimersByTimeAsync(1_050))
    expect(sentJoins(session.socket)).toHaveLength(2)
    expect(session.invalidateQueries).toHaveBeenCalledTimes(1)
  })

  it("skips a pending replay retry when the sequence advances with the same resume token", async () => {
    const { socket, result } = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", CHAT, 3, "t3", CHAT)

    act(() => result.current.sendJoin(CHAT))
    act(() => socket.receive({ type: "error", code: "replay_join_rate_limited", room: CHAT }))
    act(() =>
      socket.receive({
        type: "replay_checkpoint",
        chat_id: CHAT,
        stream_seq: 4,
        resume_token: "t3",
      })
    )

    await act(() => vi.advanceTimersByTimeAsync(1_050))
    expect(sentJoins(socket)).toStrictEqual([{ type: "join", room: CHAT, resume_token: "t3" }])
  })

  it("ignores replay_unavailable for an inactive room even when that room has a stored checkpoint", async () => {
    const { socket, result } = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", CHAT, 3, "t3", CHAT)
    writeReplayCheckpoint("me", OTHER_CHAT, 5, "t5", CHAT)

    act(() => result.current.sendJoin(CHAT))
    act(() => socket.receive({ type: "error", code: "replay_unavailable", room: OTHER_CHAT }))

    expect(socket.close).not.toHaveBeenCalled()
    expect(result.current.isConnected).toBe(true)
  })

  it("clears replay rejection debt on invalid_resume_token even if the same cursor later reappears", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const session = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", CHAT, 12, "debt-cursor", CHAT)

    act(() => session.result.current.sendJoin(CHAT))
    act(() => session.socket.receive({ type: "error", code: "replay_unavailable", room: CHAT }))
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(sockets()).toHaveLength(2)

    const replacement = lastSocket()
    act(() => replacement.onopen?.())
    act(() => replacement.receive({ type: "error", code: "invalid_resume_token", room: CHAT }))
    act(() =>
      replacement.receive({
        type: "replay_checkpoint",
        chat_id: CHAT,
        stream_seq: 12,
        resume_token: "debt-cursor",
      })
    )

    await act(() => vi.advanceTimersByTimeAsync(30_000))
    act(() => replacement.close(1006))

    await act(() => vi.advanceTimersByTimeAsync(499))
    expect(sockets()).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(sockets()).toHaveLength(3)
  })

  it("preserves replay rejection debt when re-joining the same active room", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const session = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", CHAT, 12, "debt-cursor", CHAT)

    act(() => session.result.current.sendJoin(CHAT))
    act(() => session.socket.receive({ type: "error", code: "replay_unavailable", room: CHAT }))
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(sockets()).toHaveLength(2)

    const replacement = lastSocket()
    act(() => replacement.onopen?.())
    act(() => session.result.current.sendJoin(CHAT))

    await act(() => vi.advanceTimersByTimeAsync(30_000))
    act(() => replacement.close(1006))

    await act(() => vi.advanceTimersByTimeAsync(999))
    expect(sockets()).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(sockets()).toHaveLength(3)
  })
})

describe("reconnect, edit, and delete query invalidation scopes", () => {
  it("invalidates only chats on reconnect without an active room and only active room plus chats with one", async () => {
    const session = await connected({ currentUserId: "user-a" })
    const { queryClient, invalidateQueries } = session

    const seedQueries = () => {
      queryClient.setQueryData(["chats"], { items: [], has_more: false, next_cursor: null })
      queryClient.setQueryData(["messages", CHAT], {
        items: [],
        has_more: false,
        next_cursor: null,
      })
      queryClient.setQueryData(["messages", OTHER_CHAT], {
        items: [],
        has_more: false,
        next_cursor: null,
      })
      queryClient.setQueryData(["unrelated"], { value: 1 })
    }

    seedQueries()
    invalidateQueries.mockClear()

    act(() => session.socket.close(1006))
    await flush()
    const reconnectedWithoutRoom = lastSocket()
    act(() => reconnectedWithoutRoom.onopen?.())

    expect(invalidateQueries).toHaveBeenCalledExactlyOnceWith({
      queryKey: ["chats"],
      refetchType: "active",
    })
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["messages", CHAT])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["unrelated"])?.isInvalidated).toBe(false)

    act(() => session.result.current.sendJoin(CHAT))
    seedQueries()
    invalidateQueries.mockClear()

    act(() => reconnectedWithoutRoom.close(1006))
    await flush()
    const reconnectedWithRoom = lastSocket()
    act(() => reconnectedWithRoom.onopen?.())

    expect(queryClient.getQueryState(["messages", CHAT])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["messages", OTHER_CHAT])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["unrelated"])?.isInvalidated).toBe(false)
  })

  it("matches the edited message by id and invalidates only that chat on a conflicting confirmed edit", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    const deletedFirst = makeMessage({
      id: "deleted-first",
      deleted_at: "2026-08-25T11:00:00.000Z",
    })
    const targetSecond = makeMessage({
      id: "target-second",
      content: "initial",
      edited_at: "2026-08-25T12:00:00.000Z",
    })
    queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
      items: [deletedFirst, targetSecond],
      has_more: false,
      next_cursor: null,
    })

    const op = beginMessengerOperation(queryClient, "me", CHAT, {
      kind: "edit",
      messageId: targetSecond.id,
      content: "my confirmed edit",
    })
    await runMessengerOperation(queryClient, op, async () => undefined)
    finishMessengerOperation(queryClient, op, true)

    queryClient.setQueryData<MessagesListResponse>(["messages", OTHER_CHAT], {
      items: [],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [],
      has_more: false,
      next_cursor: null,
    })

    act(() =>
      socket.receive({
        type: "message_edited",
        chat_id: CHAT,
        message_id: targetSecond.id,
        content: "conflicting server text",
        edited_at: "2026-08-25T12:01:00.000Z",
      })
    )

    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items[1]?.content
    ).toBe("my confirmed edit")
    expect(queryClient.getQueryState(["messages", CHAT])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["messages", OTHER_CHAT])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(false)
  })

  it("ignores stale message_edited frames without rebasing a queued local edit", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
      items: [makeMessage({ id: "m-1", content: "v1", edited_at: "2026-08-25T12:05:00.000Z" })],
      has_more: false,
      next_cursor: null,
    })
    const queued = beginMessengerOperation(queryClient, "me", CHAT, {
      kind: "edit",
      messageId: "m-1",
      content: "v2",
    })

    act(() =>
      socket.receive({
        type: "message_edited",
        chat_id: CHAT,
        message_id: "m-1",
        content: "stale text",
        edited_at: "2026-08-25T12:00:00.000Z",
      })
    )

    expect(finishMessengerOperation(queryClient, queued, true)).toBe(true)
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items[0]?.content
    ).toBe("v2")
  })

  it("does not retire a confirmed edit receipt when a stale message_edited frame arrives", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], {
      items: [makeMessage({ id: "m-1", content: "v1", edited_at: "2026-08-25T12:05:00.000Z" })],
      has_more: false,
      next_cursor: null,
    })
    const op = beginMessengerOperation(queryClient, "me", CHAT, {
      kind: "edit",
      messageId: "m-1",
      content: "v2",
    })
    await runMessengerOperation(queryClient, op, async () => undefined)
    finishMessengerOperation(queryClient, op, true)

    const projectedBefore = projectMessengerMessages(
      queryClient,
      "me",
      CHAT,
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])
    )

    act(() =>
      socket.receive({
        type: "message_edited",
        chat_id: CHAT,
        message_id: "m-1",
        content: "v2",
        edited_at: "2026-08-25T12:00:00.000Z",
      })
    )

    expect(classifyMessengerServerEdit(queryClient, CHAT, "m-1", "v2")).toStrictEqual({
      kind: "confirmed",
      before: { content: "v2", edited_at: "2026-08-25T12:05:00.000Z" },
    })
    expect(
      projectMessengerMessages(
        queryClient,
        "me",
        CHAT,
        queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])
      )?.items[0]?.edited_at
    ).toBe(projectedBefore?.items[0]?.edited_at)
  })

  it("clears last_message only for the deleted message's chat and invalidates only notifications plus chat queries", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    const preview = makeMessage({ id: "shared-id" })
    queryClient.setQueryData<ChatsListResponse>(["chats"], {
      items: [
        makeChat({ id: CHAT, last_message: preview }),
        makeChat({ id: OTHER_CHAT, last_message: preview }),
      ],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, { items: [] })
    queryClient.setQueryData(["unrelated-cache"], { ok: true })

    act(() =>
      socket.receive({
        type: "message_deleted",
        chat_id: CHAT,
        message_id: "shared-id",
        deleted_at: "2026-08-25T12:01:00.000Z",
      })
    )

    const chats = queryClient.getQueryData<ChatsListResponse>(["chats"])!.items
    expect(chats[0]?.last_message).toBeUndefined()
    expect(chats[1]?.last_message).toStrictEqual(preview)
    expect(queryClient.getQueryState(NOTIFICATIONS_QUERY_KEY)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["unrelated-cache"])?.isInvalidated).toBe(false)
  })
})

describe("transport ownership, online recovery, and commit-time leave guards", () => {
  it("ignores an onclose event fired after disabling before passive disconnect runs", async () => {
    const queryClient = new QueryClient()
    let activeSocket: ScriptedWebSocket | undefined

    let closedBeforeLayoutOnClose = true
    function Host({ enabled }: { enabled: boolean }) {
      useChatWebSocket({ enabled, currentUserId: "user-a" })
      useLayoutEffect(() => {
        if (!enabled && activeSocket) {
          closedBeforeLayoutOnClose = activeSocket.close.mock.calls.length > 0
          const closing = activeSocket
          activeSocket = undefined
          closing.onclose?.({ code: 1006 } as CloseEvent)
        }
      }, [enabled])
      return null
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <Host enabled={true} />
        </WebSocketProvider>
      </QueryClientProvider>
    )
    await flush()
    const socket = lastSocket()
    act(() => socket.onopen?.())
    activeSocket = socket

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <Host enabled={false} />
        </WebSocketProvider>
      </QueryClientProvider>
    )

    expect(closedBeforeLayoutOnClose).toBe(false)
    expect(socket.close).toHaveBeenCalledExactlyOnceWith(1000)
  })

  it("ignores a heartbeat ACK timeout fired after disabling before passive disconnect runs", async () => {
    const queryClient = new QueryClient()
    let activeSocket: ScriptedWebSocket | undefined
    let closedBeforeLayoutTimeout = true

    function Host({ enabled }: { enabled: boolean }) {
      useChatWebSocket({ enabled, currentUserId: "user-a" })
      useLayoutEffect(() => {
        if (!enabled && activeSocket) {
          closedBeforeLayoutTimeout = activeSocket.close.mock.calls.length > 0
          activeSocket = undefined
          vi.advanceTimersByTime(1)
        }
      }, [enabled])
      return null
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <Host enabled={true} />
        </WebSocketProvider>
      </QueryClientProvider>
    )
    await flush()
    const socket = lastSocket()
    socket.autoAcknowledgeHeartbeats = false
    act(() => socket.onopen?.())

    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(sentHeartbeats(socket)).toHaveLength(1)

    await act(() => vi.advanceTimersByTimeAsync(9_999))
    activeSocket = socket

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <Host enabled={false} />
        </WebSocketProvider>
      </QueryClientProvider>
    )

    expect(closedBeforeLayoutTimeout).toBe(false)
    expect(socket.close).toHaveBeenCalledExactlyOnceWith(1000)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(sockets()).toHaveLength(1)
  })

  it("schedules bounded recovery on online when replay is rejected and the socket closed silently", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const { socket, result } = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", CHAT, 12, "silent-close-cursor", CHAT)

    act(() => result.current.sendJoin(CHAT))
    act(() => socket.receive({ type: "rate_limit_exceeded" }))
    socket.readyState = ScriptedWebSocket.CLOSED

    act(() => window.dispatchEvent(new Event("online")))
    await act(() => vi.advanceTimersByTimeAsync(499))
    expect(sockets()).toHaveLength(1)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(sockets()).toHaveLength(2)
  })

  it("detaches the online listener when disabled so online events do not schedule replay retries", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const session = await connected({ currentUserId: "me" })
    writeReplayCheckpoint("me", CHAT, 12, "disabled-cursor", CHAT)

    act(() => session.result.current.sendJoin(CHAT))
    act(() => session.socket.receive({ type: "rate_limit_exceeded" }))

    session.rerender({ enabled: false, currentUserId: "me" })
    await flush()
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
    expect(sockets()).toHaveLength(1)

    act(() => window.dispatchEvent(new Event("online")))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
    expect(sockets()).toHaveLength(1)

    session.rerender({ enabled: true, currentUserId: "me" })
    await flush()
    expect(sockets()).toHaveLength(2)

    const resumed = lastSocket()
    act(() => resumed.onopen?.())
    act(() => resumed.close(1006))

    await act(() => vi.advanceTimersByTimeAsync(499))
    expect(sockets()).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(sockets()).toHaveLength(3)
  })

  it.each(["disable", "account switch", "unmount"] as const)(
    "does not send a leave frame on the old socket during %s commit",
    async (transition) => {
      const queryClient = new QueryClient()
      let closedBeforeLeave = true

      function Host({ enabled, currentUserId }: { enabled: boolean; currentUserId: string }) {
        const { sendLeave } = useChatWebSocket({ enabled, currentUserId })
        useLayoutEffect(() => {
          if (transition === "disable" && !enabled) {
            closedBeforeLeave = lastSocket().close.mock.calls.length > 0
            sendLeave(CHAT)
          }
          if (transition === "account switch" && currentUserId === "user-b") {
            closedBeforeLeave = lastSocket().close.mock.calls.length > 0
            sendLeave(CHAT)
          }
          return () => {
            if (transition === "unmount") {
              closedBeforeLeave = lastSocket().close.mock.calls.length > 0
              sendLeave(CHAT)
            }
          }
        }, [enabled, currentUserId, sendLeave])
        return null
      }

      const view = render(
        <QueryClientProvider client={queryClient}>
          <WebSocketProvider>
            <Host enabled={true} currentUserId="user-a" />
          </WebSocketProvider>
        </QueryClientProvider>
      )
      await flush()
      const oldSocket = lastSocket()
      act(() => oldSocket.onopen?.())

      if (transition === "disable") {
        view.rerender(
          <QueryClientProvider client={queryClient}>
            <WebSocketProvider>
              <Host enabled={false} currentUserId="user-a" />
            </WebSocketProvider>
          </QueryClientProvider>
        )
      } else if (transition === "account switch") {
        view.rerender(
          <QueryClientProvider client={queryClient}>
            <WebSocketProvider>
              <Host enabled={true} currentUserId="user-b" />
            </WebSocketProvider>
          </QueryClientProvider>
        )
      } else {
        view.unmount()
      }

      expect(closedBeforeLeave).toBe(false)
      expect(oldSocket.send).not.toHaveBeenCalled()
    }
  )
})

describe("what a closed or reconnected socket leaves behind", () => {
  it("leaves no timer behind when it unmounts while a recovery refresh is queued", async () => {
    const { socket, unmount } = await connected({ currentUserId: "user-a" })
    act(() =>
      socket.receive({
        type: "replay_checkpoint",
        chat_id: UUID_ROOM,
        refresh_required: true,
      })
    )

    act(() => unmount())

    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ["the hook unmounts", (session: Awaited<ReturnType<typeof connected>>) => session.unmount()],
    [
      "the connection drops",
      (session: Awaited<ReturnType<typeof connected>>) => act(() => session.socket.close(1006)),
    ],
  ])("releases its tab visibility listener when %s", async (_event, leave) => {
    const session = setup({ currentUserId: "user-a" })
    await flush()
    const socket = lastSocket()
    const added = vi.spyOn(document, "addEventListener")
    const removed = vi.spyOn(document, "removeEventListener")
    act(() => socket.onopen?.())
    const listeners = added.mock.calls
      .filter(([type]) => type === "visibilitychange")
      .map(([, listener]) => listener)
    expect(listeners).toHaveLength(1)

    leave({ ...session, socket })

    expect(
      removed.mock.calls
        .filter(([type]) => type === "visibilitychange")
        .map(([, listener]) => listener)
    ).toContain(listeners[0])
  })

  it("refreshes only the history that is on screen after a reconnect", async () => {
    const session = await connected({ currentUserId: "user-a" })
    const { queryClient } = session
    const fetchHistory = vi.fn(async () => ({
      items: [],
      has_more: false,
      next_cursor: null,
    }))
    await queryClient.prefetchQuery({
      queryKey: ["messages", CHAT],
      queryFn: fetchHistory,
      staleTime: Infinity,
    })
    fetchHistory.mockClear()
    act(() => session.result.current.sendJoin(CHAT))
    act(() => session.socket.close(1006))
    await flush()
    act(() => lastSocket().onopen?.())
    await flush()

    expect(queryClient.getQueryState(["messages", CHAT])?.isInvalidated).toBe(true)
    expect(fetchHistory).not.toHaveBeenCalled()
  })
})

describe("an edit by someone else against a message whose own edit was just saved", () => {
  async function saveOwnEdit(queryClient: QueryClient) {
    const target = makeMessage({
      id: "m-1",
      content: "before",
      edited_at: "2026-08-25T12:00:00.000Z",
    })
    const page = (message: Message): MessagesListResponse => ({
      items: [message],
      has_more: false,
      next_cursor: null,
    })
    queryClient.setQueryData<MessagesListResponse>(["messages", CHAT], page(target))
    const op = beginMessengerOperation(queryClient, "me", CHAT, {
      kind: "edit",
      messageId: target.id,
      content: "mine",
    })
    await runMessengerOperation(queryClient, op, async () => undefined)
    finishMessengerOperation(queryClient, op, true)
    // The response of the author's own request reached the cache.
    queryClient.setQueryData<MessagesListResponse>(
      ["messages", CHAT],
      page({ ...target, content: "mine" })
    )
  }

  const conflictingEdit = {
    type: "message_edited",
    chat_id: CHAT,
    message_id: "m-1",
    content: "someone else's text",
    edited_at: "2026-08-25T12:01:00.000Z",
  }

  it("is settled against the server when the history is on screen", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    await saveOwnEdit(queryClient)
    const fetchHistory = vi.fn(async () => ({
      items: [makeMessage({ id: "m-1", content: "server truth" })],
      has_more: false,
      next_cursor: null,
    }))
    const screen = new QueryObserver(queryClient, {
      queryKey: ["messages", CHAT],
      queryFn: fetchHistory,
      staleTime: Infinity,
    })
    const unsubscribe = screen.subscribe(() => undefined)

    act(() => socket.receive(conflictingEdit))
    await flush()

    expect(fetchHistory).toHaveBeenCalledTimes(1)
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items[0]?.content
    ).toBe("server truth")
    unsubscribe()
  })

  it("only marks a history that is not on screen as stale", async () => {
    const { socket, queryClient } = await connected({ currentUserId: "me" })
    const fetchHistory = vi.fn(async () => ({
      items: [makeMessage({ id: "m-1", content: "server truth" })],
      has_more: false,
      next_cursor: null,
    }))
    await queryClient.prefetchQuery({
      queryKey: ["messages", CHAT],
      queryFn: fetchHistory,
      staleTime: Infinity,
    })
    await saveOwnEdit(queryClient)
    fetchHistory.mockClear()

    act(() => socket.receive(conflictingEdit))
    await flush()

    expect(queryClient.getQueryState(["messages", CHAT])?.isInvalidated).toBe(true)
    expect(fetchHistory).not.toHaveBeenCalled()
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT])?.items[0]?.content
    ).toBe("mine")
  })
})

describe("typing indicator echoes", () => {
  it("ignores typing frames sent by the current user while showing peer typing", async () => {
    const { socket, result } = await connected({ currentUserId: "me" })

    act(() => socket.receive({ type: "typing", chat_id: CHAT, user_id: "me", user_name: "Me" }))
    expect(result.current.getTypingUsersForChat(CHAT)).toStrictEqual([])

    act(() =>
      socket.receive({ type: "typing", chat_id: CHAT, user_id: "peer-1", user_name: "Peer" })
    )
    expect(result.current.getTypingUsersForChat(CHAT)).toStrictEqual([
      { userId: "peer-1", userName: "Peer" },
    ])
  })
})
