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
  sent: string[] = []

  constructor(url: string) {
    this.url = url
    ScriptedWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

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

import type { Chat, ChatsListResponse, MessagesListResponse } from "@/api/chat"
import {
  clearReplayCheckpoints,
  peekReplayCheckpoint,
  writeReplayCheckpoint,
} from "../chatReplayCheckpoints"
import {
  useChatWebSocket,
  WebSocketProvider,
  type UseChatWebSocketOptions,
} from "../useChatWebSocket"

const USER = "11111111-1111-4111-8111-111111111111"
const ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const OTHER_ROOM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const TIMESTAMP = "2026-08-25T12:00:00.000Z"

type JoinFrame = {
  type: string
  room: string
  resume_token?: string
  payload?: { admission_nonce: string }
}

type HeartbeatFrame = {
  type: string
  nonce?: string
}

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))
const lastSocket = () => ScriptedWebSocket.instances.at(-1)!

const sentJoins = (socket: ScriptedWebSocket): JoinFrame[] =>
  socket.sent.map((line) => JSON.parse(line) as JoinFrame).filter((frame) => frame.type === "join")

const sentHeartbeats = (socket: ScriptedWebSocket): HeartbeatFrame[] =>
  socket.sent
    .map((line) => JSON.parse(line) as HeartbeatFrame)
    .filter((frame) => frame.type === "heartbeat_ping")

const admissionAck = (join: JoinFrame) => ({
  type: "room_admitted",
  room: join.room,
  nonce: join.payload!.admission_nonce,
})

function makeChat(id: string): Chat {
  return {
    id,
    chat_type: "dm",
    participants: [],
    unread_count: 0,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  }
}

function emptyMessages(): MessagesListResponse {
  return { items: [], has_more: false, next_cursor: null }
}

function seedRoomCaches(queryClient: QueryClient) {
  const chats: ChatsListResponse = {
    items: [makeChat(ROOM), makeChat(OTHER_ROOM)],
    has_more: false,
    next_cursor: null,
  }
  queryClient.setQueryData<ChatsListResponse>(["chats"], chats)
  queryClient.setQueryData<Chat>(["chats", ROOM], makeChat(ROOM))
  queryClient.setQueryData<MessagesListResponse>(["messages", ROOM], emptyMessages())
  queryClient.setQueryData<Chat>(["chats", OTHER_ROOM], makeChat(OTHER_ROOM))
  queryClient.setQueryData<MessagesListResponse>(["messages", OTHER_ROOM], emptyMessages())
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
    initialProps: { enabled: true, currentUserId: USER, ...options },
  })
  await flush()
  const socket = lastSocket()
  act(() => socket.open())
  return { ...hook, socket, queryClient, invalidateQueries }
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 7, 25, 12) })
  vi.clearAllMocks()
  window.sessionStorage.clear()
  clearReplayCheckpoints(USER)
  ScriptedWebSocket.instances = []
  vi.stubGlobal("WebSocket", ScriptedWebSocket)
  vi.spyOn(Math, "random").mockReturnValue(0)
  mocks.apiPost.mockReset().mockResolvedValue({ data: { ticket: "synthetic", expires_in: 15 } })
})

afterEach(() => {
  cleanup()
  clearReplayCheckpoints(USER)
  window.sessionStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("useChatWebSocket room_access_revoked handling", () => {
  it("clears the active room, drops its checkpoint, and invalidates only its caches", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const { result, socket, queryClient, invalidateQueries } = await connect()

    act(() => result.current.sendJoin(ROOM))
    const join = sentJoins(socket)[0]!
    act(() => socket.receive(admissionAck(join)))
    await flush()
    expect(result.current.admittedRoom).toBe(ROOM)

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(false)

    act(() =>
      socket.receive({
        type: "error",
        room: ROOM,
        code: "room_access_revoked",
        detail: "Access to this chat was revoked",
      })
    )

    expect(peekReplayCheckpoint(USER, ROOM)).toBeUndefined()
    expect(result.current.admittedRoom).toBeNull()
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["chats", ROOM])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["chats", OTHER_ROOM])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["messages", OTHER_ROOM])?.isInvalidated).toBe(false)

    act(() => socket.close(1006))
    await flush()
    const replacement = lastSocket()
    expect(replacement).not.toBe(socket)
    act(() => replacement.open())
    expect(sentJoins(replacement)).toStrictEqual([])
  })

  it("clears replay rejection debt for the revoked active room so backoff resets after heartbeat pong", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const { result, socket } = await connect()

    act(() => result.current.sendJoin(ROOM))
    act(() =>
      socket.receive({
        type: "error",
        room: ROOM,
        code: "replay_unavailable",
        detail: "Replay unavailable",
      })
    )
    expect(ScriptedWebSocket.instances).toHaveLength(1)

    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(2)
    const secondSocket = lastSocket()
    act(() => secondSocket.open())

    act(() =>
      secondSocket.receive({
        type: "error",
        room: ROOM,
        code: "room_access_revoked",
        detail: "Access to this chat was revoked",
      })
    )

    await act(() => vi.advanceTimersByTimeAsync(30_000))
    const ping = sentHeartbeats(secondSocket)[0]!
    act(() => secondSocket.receive({ type: "heartbeat_pong", nonce: ping.nonce }))

    act(() => secondSocket.close(1006))
    await act(() => vi.advanceTimersByTimeAsync(499))
    expect(ScriptedWebSocket.instances).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(3)
  })

  it("drops only the revoked other room checkpoint and caches while keeping the active room", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    writeReplayCheckpoint(USER, OTHER_ROOM, 3, "cursor-3", ROOM)
    const { result, socket, queryClient, invalidateQueries } = await connect()

    act(() => result.current.sendJoin(ROOM))
    const join = sentJoins(socket)[0]!
    act(() => socket.receive(admissionAck(join)))
    await flush()
    expect(result.current.admittedRoom).toBe(ROOM)

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() =>
      socket.receive({
        type: "error",
        room: OTHER_ROOM,
        code: "room_access_revoked",
        detail: "Access to this chat was revoked",
      })
    )

    expect(peekReplayCheckpoint(USER, OTHER_ROOM)).toBeUndefined()
    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(result.current.admittedRoom).toBe(ROOM)
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["chats", OTHER_ROOM])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["messages", OTHER_ROOM])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["chats", ROOM])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(false)

    act(() => socket.close(1006))
    await flush()
    const replacement = lastSocket()
    expect(replacement).not.toBe(socket)
    act(() => replacement.open())
    const rejoins = sentJoins(replacement)
    expect(rejoins).toHaveLength(1)
    expect(rejoins[0]).toMatchObject({
      type: "join",
      room: ROOM,
      resume_token: "cursor-7",
    })
  })

  it("keeps the active room replay rejection debt when another room is revoked", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    writeReplayCheckpoint(USER, OTHER_ROOM, 3, "cursor-3", ROOM)
    const { result, socket } = await connect()

    act(() => result.current.sendJoin(ROOM))
    act(() =>
      socket.receive({
        type: "error",
        room: ROOM,
        code: "replay_unavailable",
        detail: "Replay unavailable",
      })
    )

    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(2)
    const secondSocket = lastSocket()
    act(() => secondSocket.open())

    act(() => {
      secondSocket.receive({
        type: "error",
        room: OTHER_ROOM,
        code: "replay_unavailable",
        detail: "Replay unavailable",
      })
      secondSocket.receive({
        type: "error",
        room: OTHER_ROOM,
        code: "room_access_revoked",
        detail: "Access to this chat was revoked",
      })
    })

    expect(peekReplayCheckpoint(USER, OTHER_ROOM)).toBeUndefined()
    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })

    await act(() => vi.advanceTimersByTimeAsync(30_000))
    const ping = sentHeartbeats(secondSocket)[0]!
    act(() => secondSocket.receive({ type: "heartbeat_pong", nonce: ping.nonce }))

    act(() => secondSocket.close(1006))
    await act(() => vi.advanceTimersByTimeAsync(999))
    expect(ScriptedWebSocket.instances).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(3)
  })

  it("keeps the active room and invalidates nothing when room is omitted", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const { result, socket, queryClient, invalidateQueries } = await connect()

    act(() => result.current.sendJoin(ROOM))
    const join = sentJoins(socket)[0]!
    act(() => socket.receive(admissionAck(join)))
    await flush()

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() =>
      socket.receive({
        type: "error",
        code: "room_access_revoked",
        detail: "Access to this chat was revoked",
      })
    )

    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(invalidateQueries).not.toHaveBeenCalled()
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["chats", ROOM])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(false)

    act(() => socket.close(1006))
    await flush()
    const replacement = lastSocket()
    expect(replacement).not.toBe(socket)
    act(() => replacement.open())
    const rejoins = sentJoins(replacement)
    expect(rejoins).toHaveLength(1)
    expect(rejoins[0]).toMatchObject({
      type: "join",
      room: ROOM,
      resume_token: "cursor-7",
    })
  })
})
