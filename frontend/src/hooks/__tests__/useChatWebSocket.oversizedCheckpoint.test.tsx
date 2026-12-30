import { act, renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  logError: vi.fn(),
}))

function isHeartbeatPing(value: unknown): value is { type: "heartbeat_ping"; nonce: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "heartbeat_ping" &&
    "nonce" in value &&
    typeof value.nonce === "string"
  )
}

class ScriptedWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static instances: ScriptedWebSocket[] = []

  readonly url: string
  readyState = ScriptedWebSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent<string>) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null

  constructor(url: string) {
    this.url = url
    ScriptedWebSocket.instances.push(this)
  }

  send = vi.fn((payload: string) => {
    const parsed: unknown = JSON.parse(payload)
    if (isHeartbeatPing(parsed)) {
      this.receiveRaw(JSON.stringify({ type: "heartbeat_pong", nonce: parsed.nonce }))
    }
  })

  close = vi.fn((code = 1000, reason?: string) => {
    this.readyState = ScriptedWebSocket.CLOSED
    this.onclose?.(new CloseEvent("close", { code, reason }))
  })

  receiveRaw(raw: string) {
    this.onmessage?.(new MessageEvent("message", { data: raw }))
  }
}

vi.mock("@/api/client", () => ({ default: { post: mocks.apiPost } }))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import type { Chat, ChatsListResponse, Message, MessagesListResponse } from "@/api/chat"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { peekReplayCheckpoint } from "../chatReplayCheckpoints"
import { useChatWebSocket, WebSocketProvider } from "../useChatWebSocket"

const USER_UUID = "a3f1c2d4-5b6e-4f7a-8b9c-0d1e2f3a4b5c"
const PEER_UUID = "b4e2d3c5-6a7f-4e8b-9c0d-1e2f3a4b5c6d"
const CHAT_UUID = "c5d3e4f6-7b8a-4d9c-8e1f-2a3b4c5d6e7f"
const OTHER_CHAT_UUID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
const OLDER_MSG_UUID = "d6c4f5e7-8c9b-4e0d-9f2a-3b4c5d6e7f80"
const OVERSIZED_MSG_1_UUID = "e7b5a6d8-9d0c-4f1e-8a3b-4c5d6e7f8091"
const OVERSIZED_MSG_2_UUID = "f8a6b7c9-0e1d-4a2f-9b4c-5d6e7f809102"
const REPLAYED_MSG_UUID = "09b7c8da-1f2e-4b3a-8c5d-6e7f80910213"
const OVERSIZED_CONTENT = "ж".repeat(31_000)
const SECOND_OVERSIZED_CONTENT = "я".repeat(31_000)
const TICKET = { data: { ticket: "ticket-1", expires_in: 15 } }

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))
const cleanups: Array<() => void> = []

function makeMessage(id: string, content: string, createdAt: string): Message {
  return {
    id,
    chat_id: CHAT_UUID,
    sender_id: PEER_UUID,
    content,
    created_at: createdAt,
    read_status: false,
    attachments: [],
  }
}

function makeChat(lastMessage: Message): Chat {
  return {
    id: CHAT_UUID,
    chat_type: "dm",
    participants: [],
    last_message: lastMessage,
    unread_count: 1,
    created_at: "2026-08-25T11:00:00.000Z",
    updated_at: lastMessage.created_at,
  }
}

function messagesPage(items: Message[]): MessagesListResponse {
  return { items, has_more: false, next_cursor: null }
}

function chatsPage(items: Chat[]): ChatsListResponse {
  return { items, has_more: false, next_cursor: null }
}

function createDeferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function liveCheckpointEnvelope(seq: number, resumeToken: string, room = CHAT_UUID): string {
  return JSON.stringify({
    type: "new_message",
    room,
    seq,
    resume_token: resumeToken,
    payload: {
      type: "replay_checkpoint",
      chat_id: room,
      refresh_required: true,
    },
  })
}

function replayedCheckpointEnvelope(seq: number, resumeToken: string): string {
  return JSON.stringify({
    type: "replay_checkpoint",
    room: CHAT_UUID,
    seq,
    resume_token: resumeToken,
    replayed: true,
    payload: {
      type: "replay_checkpoint",
      chat_id: CHAT_UUID,
      refresh_required: true,
    },
  })
}

async function setupConnectedSession() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider>{children}</WebSocketProvider>
    </QueryClientProvider>
  )
  const hook = renderHook(() => useChatWebSocket({ enabled: true, currentUserId: USER_UUID }), {
    wrapper,
  })
  cleanups.push(() => {
    hook.unmount()
    queryClient.clear()
  })

  await flush()
  const socket = ScriptedWebSocket.instances[0]
  if (!socket) {
    throw new Error("Expected WebSocket instance to be created")
  }
  act(() => socket.onopen?.())
  act(() => hook.result.current.sendJoin(CHAT_UUID))
  return { ...hook, queryClient, socket }
}

function observeChatQueries(
  queryClient: QueryClient,
  fetchMessages: () => Promise<MessagesListResponse>,
  fetchChats: () => Promise<ChatsListResponse>
) {
  const messagesObserver = new QueryObserver<MessagesListResponse>(queryClient, {
    queryKey: ["messages", CHAT_UUID],
    queryFn: fetchMessages,
    staleTime: Infinity,
  })
  const chatsObserver = new QueryObserver<ChatsListResponse>(queryClient, {
    queryKey: ["chats"],
    queryFn: fetchChats,
    staleTime: Infinity,
  })
  const unsubscribeMessages = messagesObserver.subscribe(() => undefined)
  const unsubscribeChats = chatsObserver.subscribe(() => undefined)
  cleanups.push(() => {
    unsubscribeMessages()
    unsubscribeChats()
  })
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 7, 25, 12) })
  vi.clearAllMocks()
  window.sessionStorage.clear()
  ScriptedWebSocket.instances = []
  vi.stubGlobal("WebSocket", ScriptedWebSocket)
  vi.spyOn(Math, "random").mockReturnValue(0)
  mocks.apiPost.mockReset().mockResolvedValue(TICKET)
})

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
  window.sessionStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("oversized chat message checkpoints", () => {
  it("refetches messages and chats immediately on a live oversized checkpoint", async () => {
    const olderMsg = makeMessage(OLDER_MSG_UUID, "older message", "2026-08-25T11:55:00.000Z")
    const oversizedMsg = makeMessage(
      OVERSIZED_MSG_1_UUID,
      OVERSIZED_CONTENT,
      "2026-08-25T12:00:00.000Z"
    )
    const { queryClient, result, socket } = await setupConnectedSession()
    queryClient.setQueryData<MessagesListResponse>(
      ["messages", CHAT_UUID],
      messagesPage([olderMsg])
    )
    queryClient.setQueryData<ChatsListResponse>(["chats"], chatsPage([makeChat(olderMsg)]))

    const fetchMessages = vi.fn(() => Promise.resolve(messagesPage([olderMsg, oversizedMsg])))
    const fetchChats = vi.fn(() => Promise.resolve(chatsPage([makeChat(oversizedMsg)])))
    observeChatQueries(queryClient, fetchMessages, fetchChats)
    expect(fetchMessages).not.toHaveBeenCalled()
    expect(fetchChats).not.toHaveBeenCalled()

    act(() => socket.receiveRaw(liveCheckpointEnvelope(5, "tok-5")))
    await flush()

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(fetchChats).toHaveBeenCalledTimes(1)
    const cachedMessages = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_UUID])
    expect(cachedMessages?.items).toStrictEqual([olderMsg, oversizedMsg])
    expect(cachedMessages?.items[1]?.content).toBe(OVERSIZED_CONTENT)
    const cachedChats = queryClient.getQueryData<ChatsListResponse>(["chats"])
    expect(cachedChats?.items[0]?.last_message).toStrictEqual(oversizedMsg)
    expect(socket.close).not.toHaveBeenCalled()
    expect(ScriptedWebSocket.instances).toHaveLength(1)
    expect(result.current.isConnected).toBe(true)
    expect(peekReplayCheckpoint(USER_UUID, CHAT_UUID)).toStrictEqual({
      sequence: 5,
      resumeToken: "tok-5",
    })
  })

  it("still refetches a missed message when the session epoch moves for the same account", async () => {
    const olderMsg = makeMessage(OLDER_MSG_UUID, "older message", "2026-08-25T11:55:00.000Z")
    const { queryClient, socket } = await setupConnectedSession()
    queryClient.setQueryData<MessagesListResponse>(
      ["messages", CHAT_UUID],
      messagesPage([olderMsg])
    )
    queryClient.setQueryData<ChatsListResponse>(["chats"], chatsPage([makeChat(olderMsg)]))
    const fetchMessages = vi.fn(() => Promise.resolve(messagesPage([olderMsg])))
    const fetchChats = vi.fn(() => Promise.resolve(chatsPage([makeChat(olderMsg)])))
    observeChatQueries(queryClient, fetchMessages, fetchChats)

    act(() => {
      socket.receiveRaw(liveCheckpointEnvelope(5, "tok-5"))
      invalidateSessionEpoch()
    })
    await flush()

    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(fetchChats).toHaveBeenCalledTimes(1)
  })

  it("throttles a second oversized checkpoint until the 60 second boundary", async () => {
    const olderMsg = makeMessage(OLDER_MSG_UUID, "older message", "2026-08-25T11:55:00.000Z")
    const firstOversized = makeMessage(
      OVERSIZED_MSG_1_UUID,
      OVERSIZED_CONTENT,
      "2026-08-25T12:00:00.000Z"
    )
    const secondOversized = makeMessage(
      OVERSIZED_MSG_2_UUID,
      SECOND_OVERSIZED_CONTENT,
      "2026-08-25T12:00:05.000Z"
    )
    const { queryClient, result, socket } = await setupConnectedSession()
    queryClient.setQueryData<MessagesListResponse>(
      ["messages", CHAT_UUID],
      messagesPage([olderMsg])
    )
    queryClient.setQueryData<ChatsListResponse>(["chats"], chatsPage([makeChat(olderMsg)]))

    let serverMessages = messagesPage([olderMsg, firstOversized])
    let serverChats = chatsPage([makeChat(firstOversized)])
    const fetchMessages = vi.fn(() => Promise.resolve(serverMessages))
    const fetchChats = vi.fn(() => Promise.resolve(serverChats))
    observeChatQueries(queryClient, fetchMessages, fetchChats)

    act(() => socket.receiveRaw(liveCheckpointEnvelope(5, "tok-5")))
    await flush()
    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(fetchChats).toHaveBeenCalledTimes(1)
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_UUID])?.items
    ).toStrictEqual([olderMsg, firstOversized])

    await act(() => vi.advanceTimersByTimeAsync(5_000))
    serverMessages = messagesPage([olderMsg, firstOversized, secondOversized])
    serverChats = chatsPage([makeChat(secondOversized)])
    act(() => socket.receiveRaw(liveCheckpointEnvelope(6, "tok-6")))
    await flush()

    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(fetchChats).toHaveBeenCalledTimes(1)
    expect(peekReplayCheckpoint(USER_UUID, CHAT_UUID)).toStrictEqual({
      sequence: 6,
      resumeToken: "tok-6",
    })

    await act(() => vi.advanceTimersByTimeAsync(54_999))
    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(fetchChats).toHaveBeenCalledTimes(1)
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_UUID])?.items
    ).toStrictEqual([olderMsg, firstOversized])

    await act(() => vi.advanceTimersByTimeAsync(1))
    await flush()

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(fetchMessages).toHaveBeenCalledTimes(2)
    expect(fetchChats).toHaveBeenCalledTimes(2)
    const cachedMessages = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_UUID])
    expect(cachedMessages?.items).toStrictEqual([olderMsg, firstOversized, secondOversized])
    expect(cachedMessages?.items[2]?.content).toBe(SECOND_OVERSIZED_CONTENT)
    const cachedChats = queryClient.getQueryData<ChatsListResponse>(["chats"])
    expect(cachedChats?.items[0]?.last_message).toStrictEqual(secondOversized)
    expect(peekReplayCheckpoint(USER_UUID, CHAT_UUID)).toStrictEqual({
      sequence: 6,
      resumeToken: "tok-6",
    })
    expect(socket.close).not.toHaveBeenCalled()
    expect(ScriptedWebSocket.instances).toHaveLength(1)
    expect(result.current.isConnected).toBe(true)
  })

  it("loads a replayed oversized checkpoint and advances the replay cursor", async () => {
    const olderMsg = makeMessage(OLDER_MSG_UUID, "older message", "2026-08-25T11:55:00.000Z")
    const replayedMsg = makeMessage(
      REPLAYED_MSG_UUID,
      OVERSIZED_CONTENT,
      "2026-08-25T12:00:10.000Z"
    )
    const { queryClient, result, socket } = await setupConnectedSession()
    queryClient.setQueryData<MessagesListResponse>(
      ["messages", CHAT_UUID],
      messagesPage([olderMsg])
    )
    queryClient.setQueryData<ChatsListResponse>(["chats"], chatsPage([makeChat(olderMsg)]))

    const fetchMessages = vi.fn(() => Promise.resolve(messagesPage([olderMsg, replayedMsg])))
    const fetchChats = vi.fn(() => Promise.resolve(chatsPage([makeChat(replayedMsg)])))
    observeChatQueries(queryClient, fetchMessages, fetchChats)

    act(() => socket.receiveRaw(replayedCheckpointEnvelope(7, "tok-7")))
    await flush()

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(fetchChats).toHaveBeenCalledTimes(1)
    const cachedMessages = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_UUID])
    expect(cachedMessages?.items).toStrictEqual([olderMsg, replayedMsg])
    expect(cachedMessages?.items[1]?.content).toBe(OVERSIZED_CONTENT)
    const cachedChats = queryClient.getQueryData<ChatsListResponse>(["chats"])
    expect(cachedChats?.items[0]?.last_message).toStrictEqual(replayedMsg)
    expect(peekReplayCheckpoint(USER_UUID, CHAT_UUID)).toStrictEqual({
      sequence: 7,
      resumeToken: "tok-7",
    })
    expect(socket.close).not.toHaveBeenCalled()
    expect(ScriptedWebSocket.instances).toHaveLength(1)
    expect(result.current.isConnected).toBe(true)
  })

  it("refetches after a pending initial fetch settles when a checkpoint arrived", async () => {
    const olderMsg = makeMessage(OLDER_MSG_UUID, "older message", "2026-08-25T11:55:00.000Z")
    const oversizedMsg = makeMessage(
      OVERSIZED_MSG_1_UUID,
      OVERSIZED_CONTENT,
      "2026-08-25T12:00:00.000Z"
    )
    const { queryClient, result, socket } = await setupConnectedSession()
    queryClient.setQueryData<ChatsListResponse>(["chats"], chatsPage([makeChat(olderMsg)]))

    const initialFetch = createDeferred<MessagesListResponse>()
    let serverMessages = messagesPage([olderMsg])
    let callCount = 0
    const fetchMessages = vi.fn(() => {
      callCount += 1
      if (callCount === 1) return initialFetch.promise
      return Promise.resolve(serverMessages)
    })
    const fetchChats = vi.fn(() => Promise.resolve(chatsPage([makeChat(oversizedMsg)])))
    observeChatQueries(queryClient, fetchMessages, fetchChats)

    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryData(["messages", CHAT_UUID])).toBeUndefined()
    expect(queryClient.getQueryState(["messages", CHAT_UUID])?.fetchStatus).toBe("fetching")

    act(() => socket.receiveRaw(liveCheckpointEnvelope(5, "tok-5")))
    await flush()

    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryData(["messages", CHAT_UUID])).toBeUndefined()

    serverMessages = messagesPage([olderMsg, oversizedMsg])
    initialFetch.resolve(messagesPage([olderMsg]))
    await flush()
    await flush()

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(fetchMessages).toHaveBeenCalledTimes(2)
    const cachedMessages = queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_UUID])
    expect(cachedMessages?.items).toStrictEqual([olderMsg, oversizedMsg])
    expect(cachedMessages?.items[1]?.content).toBe(OVERSIZED_CONTENT)
    expect(peekReplayCheckpoint(USER_UUID, CHAT_UUID)).toStrictEqual({
      sequence: 5,
      resumeToken: "tok-5",
    })
    expect(socket.close).not.toHaveBeenCalled()
    expect(ScriptedWebSocket.instances).toHaveLength(1)
    expect(result.current.isConnected).toBe(true)
  })

  it("does not repeat the shared initial fetch after unmount clears room recovery", async () => {
    const olderMsg = makeMessage(OLDER_MSG_UUID, "older message", "2026-08-25T11:55:00.000Z")
    const oversizedMsg = makeMessage(
      OVERSIZED_MSG_1_UUID,
      OVERSIZED_CONTENT,
      "2026-08-25T12:00:00.000Z"
    )
    const { queryClient, socket, unmount } = await setupConnectedSession()
    queryClient.setQueryData<ChatsListResponse>(["chats"], chatsPage([makeChat(olderMsg)]))

    const initialFetch = createDeferred<MessagesListResponse>()
    let serverMessages = messagesPage([olderMsg])
    let callCount = 0
    const fetchMessages = vi.fn(() => {
      callCount += 1
      if (callCount === 1) return initialFetch.promise
      return Promise.resolve(serverMessages)
    })
    const fetchChats = vi.fn(() => Promise.resolve(chatsPage([makeChat(oversizedMsg)])))
    observeChatQueries(queryClient, fetchMessages, fetchChats)

    act(() => socket.receiveRaw(liveCheckpointEnvelope(5, "tok-5")))
    await flush()
    expect(fetchMessages).toHaveBeenCalledTimes(1)

    act(() => unmount())
    serverMessages = messagesPage([olderMsg, oversizedMsg])
    initialFetch.resolve(messagesPage([olderMsg]))
    await flush()
    await flush()

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_UUID])?.items
    ).toStrictEqual([olderMsg])
  })

  it("does not schedule a third fetch when a room with data is already refetching", async () => {
    const olderMsg = makeMessage(OLDER_MSG_UUID, "older message", "2026-08-25T11:55:00.000Z")
    const oversizedMsg = makeMessage(
      OVERSIZED_MSG_1_UUID,
      OVERSIZED_CONTENT,
      "2026-08-25T12:00:00.000Z"
    )
    const { queryClient, socket } = await setupConnectedSession()
    queryClient.setQueryData<MessagesListResponse>(
      ["messages", CHAT_UUID],
      messagesPage([olderMsg])
    )
    queryClient.setQueryData<ChatsListResponse>(["chats"], chatsPage([makeChat(olderMsg)]))

    const backgroundFetch = createDeferred<MessagesListResponse>()
    let callCount = 0
    const fetchMessages = vi.fn(() => {
      callCount += 1
      if (callCount === 1) return backgroundFetch.promise
      return Promise.resolve(messagesPage([olderMsg, oversizedMsg]))
    })
    const fetchChats = vi.fn(() => Promise.resolve(chatsPage([makeChat(oversizedMsg)])))
    observeChatQueries(queryClient, fetchMessages, fetchChats)

    const backgroundPromise = queryClient.refetchQueries({ queryKey: ["messages", CHAT_UUID] })
    expect(fetchMessages).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryState(["messages", CHAT_UUID])?.fetchStatus).toBe("fetching")

    act(() => socket.receiveRaw(liveCheckpointEnvelope(5, "tok-5")))
    await flush()
    backgroundFetch.resolve(messagesPage([olderMsg]))
    await backgroundPromise
    await flush()
    await flush()

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(fetchMessages).toHaveBeenCalledTimes(2)
    expect(
      queryClient.getQueryData<MessagesListResponse>(["messages", CHAT_UUID])?.items
    ).toStrictEqual([olderMsg, oversizedMsg])
  })

  it("advances the cursor for an uncached unobserved room without fetching", async () => {
    const { queryClient, result, socket } = await setupConnectedSession()
    queryClient.setQueryData<MessagesListResponse>(["messages", CHAT_UUID], messagesPage([]))
    queryClient.setQueryData<ChatsListResponse>(["chats"], chatsPage([]))
    const fetchMessages = vi.fn(() => Promise.resolve(messagesPage([])))
    const fetchChats = vi.fn(() => Promise.resolve(chatsPage([])))
    observeChatQueries(queryClient, fetchMessages, fetchChats)

    expect(queryClient.getQueryState(["messages", OTHER_CHAT_UUID])).toBeUndefined()
    act(() => socket.receiveRaw(liveCheckpointEnvelope(5, "tok-5", OTHER_CHAT_UUID)))
    await flush()

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(fetchMessages).not.toHaveBeenCalled()
    expect(fetchChats).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryData(["messages", OTHER_CHAT_UUID])).toBeUndefined()
    expect(peekReplayCheckpoint(USER_UUID, OTHER_CHAT_UUID)).toStrictEqual({
      sequence: 5,
      resumeToken: "tok-5",
    })
    expect(socket.close).not.toHaveBeenCalled()
    expect(result.current.isConnected).toBe(true)
  })
})
