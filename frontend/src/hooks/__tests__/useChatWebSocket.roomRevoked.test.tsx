import { act, cleanup, renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AxiosError, type AxiosResponse } from "axios"
import { type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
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

vi.mock("@/api/client", () => ({ default: { post: mocks.apiPost, get: mocks.apiGet } }))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import type { Chat, ChatsListResponse, MessagesListResponse } from "@/api/chat"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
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
const OTHER_USER = "22222222-2222-4222-8222-222222222222"
const ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const OTHER_ROOM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const TIMESTAMP = "2026-08-25T12:00:00.000Z"
const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"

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

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function httpError(status: number) {
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
  } as AxiosResponse)
}

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))
const lastSocket = () => ScriptedWebSocket.instances.at(-1)!

const sentJoins = (socket: ScriptedWebSocket): JoinFrame[] =>
  socket.sent.map((line) => JSON.parse(line) as JoinFrame).filter((frame) => frame.type === "join")

const sentLeaves = (socket: ScriptedWebSocket): { type: string; room: string }[] =>
  socket.sent
    .map((line) => JSON.parse(line) as { type: string; room: string })
    .filter((frame) => frame.type === "leave")

const sentHeartbeats = (socket: ScriptedWebSocket): HeartbeatFrame[] =>
  socket.sent
    .map((line) => JSON.parse(line) as HeartbeatFrame)
    .filter((frame) => frame.type === "heartbeat_ping")

const admissionAck = (join: JoinFrame) => ({
  type: "room_admitted",
  room: join.room,
  nonce: join.payload!.admission_nonce,
})

function revokedFrame(room?: string) {
  return {
    type: "error",
    ...(room === undefined ? {} : { room }),
    code: "room_access_revoked",
    detail: "Access to this chat was revoked",
  }
}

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

async function joinAndAdmit(
  sendJoin: (room: string) => void,
  socket: ScriptedWebSocket,
  room: string
) {
  act(() => sendJoin(room))
  const join = sentJoins(socket).at(-1)!
  act(() => socket.receive(admissionAck(join)))
  await flush()
  return join
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 7, 25, 12) })
  vi.clearAllMocks()
  window.sessionStorage.clear()
  clearReplayCheckpoints(USER)
  clearReplayCheckpoints(OTHER_USER)
  ScriptedWebSocket.instances = []
  vi.stubGlobal("WebSocket", ScriptedWebSocket)
  vi.spyOn(Math, "random").mockReturnValue(0)
  mocks.apiGet.mockReset().mockImplementation(() => new Promise(() => undefined))
  mocks.apiPost.mockReset().mockResolvedValue({ data: { ticket: "synthetic", expires_in: 15 } })
})

afterEach(() => {
  cleanup()
  clearReplayCheckpoints(USER)
  clearReplayCheckpoints(OTHER_USER)
  window.sessionStorage.clear()
  window.localStorage.removeItem(SESSION_GENERATION_KEY)
  acceptBrowserSessionGeneration()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("useChatWebSocket room_access_revoked handling", () => {
  it.each([403, 404])(
    "confirms %i from the server before clearing the active room checkpoint and messages",
    async (status) => {
      writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
      const pending = createDeferred<{ data: Chat }>()
      mocks.apiGet.mockReturnValueOnce(pending.promise)
      const onRoomAccessRevoked = vi.fn()
      const { result, socket, queryClient, invalidateQueries } = await connect({
        onRoomAccessRevoked,
      })

      await joinAndAdmit(result.current.sendJoin, socket, ROOM)
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["messages", ROOM],
        refetchType: "active",
      })

      seedRoomCaches(queryClient)
      invalidateQueries.mockClear()

      act(() => socket.receive(revokedFrame(ROOM)))

      expect(onRoomAccessRevoked).toHaveBeenCalledTimes(1)
      expect(onRoomAccessRevoked).toHaveBeenCalledWith(ROOM)
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["chats"] })
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["notifications"] })
      expect(invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: ["messages", ROOM],
        refetchType: "active",
      })
      expect(mocks.logError).not.toHaveBeenCalled()
      expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
        sequence: 7,
        resumeToken: "cursor-7",
      })
      expect(mocks.apiGet).toHaveBeenCalledTimes(1)
      expect(mocks.apiGet).toHaveBeenCalledWith(`/chats/${ROOM}`, {
        headers: { "Cache-Control": "no-store" },
      })

      act(() => pending.reject(httpError(status)))
      await flush()

      expect(peekReplayCheckpoint(USER, ROOM)).toBeUndefined()
      expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(["messages", OTHER_ROOM])?.isInvalidated).toBe(false)

      act(() => socket.close(1006))
      await flush()
      const replacement = lastSocket()
      expect(replacement).not.toBe(socket)
      act(() => replacement.open())
      expect(sentJoins(replacement)).toStrictEqual([])
    }
  )

  it("keeps the checkpoint and rejoins the open socket when the server answers 200 OK", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const onRoomAccessRevoked = vi.fn()
    const { result, socket, queryClient, invalidateQueries } = await connect({
      onRoomAccessRevoked,
    })

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => socket.receive(revokedFrame(ROOM)))

    expect(onRoomAccessRevoked).toHaveBeenCalledWith(ROOM)
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["chats"] })
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["notifications"] })
    expect(invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ["messages", ROOM],
      refetchType: "active",
    })
    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(sentJoins(socket)).toHaveLength(1)

    act(() => pending.resolve({ data: makeChat(ROOM) }))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    const joins = sentJoins(socket)
    expect(joins).toHaveLength(2)
    expect(joins[1]).toMatchObject({
      type: "join",
      room: ROOM,
      resume_token: "cursor-7",
    })

    invalidateQueries.mockClear()
    act(() => socket.receive(admissionAck(joins[1]!)))
    await flush()
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", ROOM],
      refetchType: "active",
    })
  })

  it.each([
    ["a 503 response", () => httpError(503)],
    ["a network failure", () => new Error("offline")],
    ["an Axios network failure without a response", () => new AxiosError("offline")],
  ])(
    "keeps the checkpoint and rejoins when access verification fails with %s",
    async (_label, makeError) => {
      writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
      const pending = createDeferred<{ data: Chat }>()
      mocks.apiGet.mockReturnValueOnce(pending.promise)
      const { result, socket } = await connect()

      await joinAndAdmit(result.current.sendJoin, socket, ROOM)
      act(() => socket.receive(revokedFrame(ROOM)))

      act(() => pending.reject(makeError()))
      await flush()

      expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
        sequence: 7,
        resumeToken: "cursor-7",
      })
      const joins = sentJoins(socket)
      expect(joins).toHaveLength(2)
      expect(joins[1]).toMatchObject({
        type: "join",
        room: ROOM,
        resume_token: "cursor-7",
      })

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
    }
  )

  it("clears replay rejection debt after a confirmed 403 so backoff resets on heartbeat pong", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    mocks.apiGet.mockRejectedValueOnce(httpError(403))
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

    act(() => secondSocket.receive(revokedFrame(ROOM)))
    await flush()
    expect(peekReplayCheckpoint(USER, ROOM)).toBeUndefined()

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

  it("preserves replay rejection debt when the server confirms membership with 200 OK", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    mocks.apiGet.mockResolvedValueOnce({ data: makeChat(ROOM) })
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

    act(() => secondSocket.receive(revokedFrame(ROOM)))
    await flush()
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

  it("drops only a revoked background room on 403 while keeping the active room", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    writeReplayCheckpoint(USER, OTHER_ROOM, 3, "cursor-3", ROOM)
    mocks.apiGet.mockRejectedValueOnce(httpError(403))
    const { result, socket, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => socket.receive(revokedFrame(OTHER_ROOM)))
    await flush()

    expect(mocks.apiGet).toHaveBeenCalledWith(`/chats/${OTHER_ROOM}`, {
      headers: { "Cache-Control": "no-store" },
    })
    expect(peekReplayCheckpoint(USER, OTHER_ROOM)).toBeUndefined()
    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["chats", OTHER_ROOM])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["messages", OTHER_ROOM])?.isInvalidated).toBe(true)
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

  it("keeps the active room replay rejection debt when another room is denied with 403", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    writeReplayCheckpoint(USER, OTHER_ROOM, 3, "cursor-3", ROOM)
    mocks.apiGet.mockRejectedValueOnce(httpError(403))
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
      secondSocket.receive(revokedFrame(OTHER_ROOM))
    })
    await flush()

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

  it("keeps a background room checkpoint without joining it when the server answers 200 OK", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    writeReplayCheckpoint(USER, OTHER_ROOM, 3, "cursor-3", ROOM)
    mocks.apiGet.mockResolvedValueOnce({ data: makeChat(OTHER_ROOM) })
    const { result, socket } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(OTHER_ROOM)))
    await flush()

    expect(peekReplayCheckpoint(USER, OTHER_ROOM)).toStrictEqual({
      sequence: 3,
      resumeToken: "cursor-3",
    })
    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(sentJoins(socket)).toHaveLength(1)
  })

  it("does not send a duplicate join when 200 OK settles after reconnect already rejoined", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket: ws1, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, ws1, ROOM)
    act(() => ws1.receive(revokedFrame(ROOM)))

    act(() => ws1.close(1006))
    await flush()
    const ws2 = lastSocket()
    expect(ws2).not.toBe(ws1)
    act(() => ws2.open())
    const reconnectJoins = sentJoins(ws2)
    expect(reconnectJoins).toHaveLength(1)
    expect(reconnectJoins[0]).toMatchObject({
      type: "join",
      room: ROOM,
      resume_token: "cursor-7",
    })
    invalidateQueries.mockClear()
    act(() => ws2.receive(admissionAck(reconnectJoins[0]!)))
    await flush()
    expect(invalidateQueries).toHaveBeenCalledTimes(1)
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", ROOM],
      refetchType: "active",
    })

    act(() => pending.resolve({ data: makeChat(ROOM) }))
    await flush()

    expect(sentJoins(ws2)).toHaveLength(1)
  })

  it("clears a pending reconnect admission attempt when 403 settles after reconnect", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket: ws1, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, ws1, ROOM)
    act(() => ws1.receive(revokedFrame(ROOM)))

    act(() => ws1.close(1006))
    await flush()
    const ws2 = lastSocket()
    expect(ws2).not.toBe(ws1)
    act(() => ws2.open())
    const pendingJoin = sentJoins(ws2)[0]!

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => pending.reject(httpError(403)))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toBeUndefined()
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(true)
    expect(sentLeaves(ws2)).toStrictEqual([{ type: "leave", room: ROOM }])

    invalidateQueries.mockClear()
    act(() => ws2.receive(admissionAck(pendingJoin)))
    await flush()
    expect(invalidateQueries).not.toHaveBeenCalled()

    act(() => ws2.close(1006))
    await flush()
    const ws3 = lastSocket()
    expect(ws3).not.toBe(ws2)
    act(() => ws3.open())
    expect(sentJoins(ws3)).toStrictEqual([])
  })

  it("handles ws2.send throwing when sending leave after a late 403 on reconnect", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket: ws1 } = await connect()

    await joinAndAdmit(result.current.sendJoin, ws1, ROOM)
    act(() => ws1.receive(revokedFrame(ROOM)))

    act(() => ws1.close(1006))
    await flush()
    const ws2 = lastSocket()
    expect(ws2).not.toBe(ws1)
    act(() => ws2.open())
    expect(sentJoins(ws2)).toHaveLength(1)
    vi.spyOn(ws2, "send").mockImplementation(() => {
      throw new Error("socket closed")
    })

    act(() => pending.reject(httpError(403)))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toBeUndefined()
    expect(mocks.logError).not.toHaveBeenCalled()

    act(() => ws2.close(1006))
    await flush()
    const ws3 = lastSocket()
    expect(ws3).not.toBe(ws2)
    act(() => ws3.open())
    expect(sentJoins(ws3)).toStrictEqual([])
  })

  it("calls onAuthError without rejoining or dropping the checkpoint when access verification returns 401", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const onAuthError = vi.fn()
    const { result, socket } = await connect({ onAuthError })

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(ROOM)))

    act(() => pending.reject(httpError(401)))
    await flush()

    expect(onAuthError).toHaveBeenCalledTimes(1)
    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(sentJoins(socket)).toHaveLength(1)
  })

  it("preserves a pending admission attempt for another room when 403 denies the previous room", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    writeReplayCheckpoint(USER, OTHER_ROOM, 3, "cursor-3", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket: ws1, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, ws1, ROOM)
    act(() => ws1.receive(revokedFrame(ROOM)))

    act(() => ws1.close(1006))
    await flush()
    const ws2 = lastSocket()
    expect(ws2).not.toBe(ws1)
    act(() => ws2.open())
    act(() => result.current.sendJoin(OTHER_ROOM))
    const otherJoin = sentJoins(ws2).at(-1)!

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => pending.reject(httpError(403)))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toBeUndefined()
    expect(peekReplayCheckpoint(USER, OTHER_ROOM)).toStrictEqual({
      sequence: 3,
      resumeToken: "cursor-3",
    })
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(true)

    invalidateQueries.mockClear()
    act(() => ws2.receive(admissionAck(otherJoin)))
    await flush()
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", OTHER_ROOM],
      refetchType: "active",
    })
  })

  it("rejoins on the next socket when the previous socket closed before 200 OK settled", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket: ws1 } = await connect()

    await joinAndAdmit(result.current.sendJoin, ws1, ROOM)
    act(() => ws1.receive(revokedFrame(ROOM)))
    act(() => ws1.close(1006))
    expect(ScriptedWebSocket.instances).toHaveLength(1)

    act(() => pending.resolve({ data: makeChat(ROOM) }))
    await flush()

    expect(ScriptedWebSocket.instances).toHaveLength(1)
    expect(sentJoins(ws1)).toHaveLength(1)

    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()
    const ws2 = lastSocket()
    expect(ws2).not.toBe(ws1)
    act(() => ws2.open())
    const rejoins = sentJoins(ws2)
    expect(rejoins).toHaveLength(1)
    expect(rejoins[0]).toMatchObject({
      type: "join",
      room: ROOM,
      resume_token: "cursor-7",
    })
  })

  it("drops the active room cleanly when the socket is already closed before 403 settles", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket: ws1, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, ws1, ROOM)
    act(() => ws1.receive(revokedFrame(ROOM)))
    act(() => ws1.close(1006))
    expect(ScriptedWebSocket.instances).toHaveLength(1)

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => pending.reject(httpError(403)))
    await flush()

    expect(ScriptedWebSocket.instances).toHaveLength(1)
    expect(peekReplayCheckpoint(USER, ROOM)).toBeUndefined()
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(true)

    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()
    const ws2 = lastSocket()
    expect(ws2).not.toBe(ws1)
    act(() => ws2.open())
    expect(sentJoins(ws2)).toStrictEqual([])
  })

  it("ignores a late 403 after switching accounts", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket, rerender, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(ROOM)))

    rerender({ enabled: true, currentUserId: OTHER_USER })
    await flush()
    writeReplayCheckpoint(OTHER_USER, ROOM, 9, "other-cursor", ROOM)
    const otherSocket = lastSocket()
    expect(otherSocket).not.toBe(socket)
    act(() => otherSocket.open())
    await joinAndAdmit(result.current.sendJoin, otherSocket, ROOM)

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => pending.reject(httpError(403)))
    await flush()

    expect(peekReplayCheckpoint(OTHER_USER, ROOM)).toStrictEqual({
      sequence: 9,
      resumeToken: "other-cursor",
    })
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(false)
  })

  it("ignores a late 200 OK after switching accounts", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket, rerender } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(ROOM)))

    rerender({ enabled: true, currentUserId: OTHER_USER })
    await flush()
    writeReplayCheckpoint(OTHER_USER, ROOM, 9, "other-cursor", ROOM)
    const otherSocket = lastSocket()
    expect(otherSocket).not.toBe(socket)
    act(() => otherSocket.open())
    await joinAndAdmit(result.current.sendJoin, otherSocket, ROOM)

    act(() => pending.resolve({ data: makeChat(ROOM) }))
    await flush()

    expect(sentJoins(otherSocket)).toHaveLength(1)
    expect(peekReplayCheckpoint(OTHER_USER, ROOM)).toStrictEqual({
      sequence: 9,
      resumeToken: "other-cursor",
    })
  })

  it("ignores a late 403 after unmount", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket, unmount, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(ROOM)))
    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    unmount()

    act(() => pending.reject(httpError(403)))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(false)
  })

  it("ignores a late 403 after a cross-tab session change", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(ROOM)))
    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => {
      window.localStorage.setItem(
        SESSION_GENERATION_KEY,
        JSON.stringify({ nonce: "other-tab", hash: null })
      )
      invalidateSessionEpoch()
    })

    act(() => pending.reject(httpError(403)))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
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

  it("lets the newest revocation check win when duplicate frames overlap", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const first = createDeferred<{ data: Chat }>()
    const second = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { result, socket, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(ROOM)))
    act(() => socket.receive(revokedFrame(ROOM)))
    expect(mocks.apiGet).toHaveBeenCalledTimes(2)

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => first.resolve({ data: makeChat(ROOM) }))
    await flush()

    expect(sentJoins(socket)).toHaveLength(1)
    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })

    act(() => second.reject(httpError(403)))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toBeUndefined()
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(true)
  })

  it("ignores a late 403 after an explicit leave and rejoin", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket, queryClient, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(ROOM)))

    act(() => result.current.sendLeave(ROOM))
    invalidateQueries.mockClear()
    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", ROOM],
      refetchType: "active",
    })

    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => pending.reject(httpError(403)))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(false)
  })

  it("handles socket.send throwing during rejoin after 200 OK", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const pending = createDeferred<{ data: Chat }>()
    mocks.apiGet.mockReturnValueOnce(pending.promise)
    const { result, socket, invalidateQueries } = await connect()

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    act(() => socket.receive(revokedFrame(ROOM)))
    let failedJoin: JoinFrame | undefined
    vi.spyOn(socket, "send").mockImplementation((payload: string) => {
      failedJoin = JSON.parse(payload) as JoinFrame
      throw new Error("socket closed")
    })

    invalidateQueries.mockClear()
    act(() => pending.resolve({ data: makeChat(ROOM) }))
    await flush()

    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(failedJoin?.payload?.admission_nonce).toMatch(/^[0-9a-f]{32}$/)
    act(() => socket.receive(admissionAck(failedJoin!)))
    expect(invalidateQueries).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()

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

  it("keeps the active room, ignores the API check, and logs an error when room is omitted", async () => {
    writeReplayCheckpoint(USER, ROOM, 7, "cursor-7", ROOM)
    const onRoomAccessRevoked = vi.fn()
    const { result, socket, queryClient, invalidateQueries } = await connect({
      onRoomAccessRevoked,
    })

    await joinAndAdmit(result.current.sendJoin, socket, ROOM)
    seedRoomCaches(queryClient)
    invalidateQueries.mockClear()

    act(() => socket.receive(revokedFrame()))

    expect(peekReplayCheckpoint(USER, ROOM)).toStrictEqual({
      sequence: 7,
      resumeToken: "cursor-7",
    })
    expect(mocks.apiGet).not.toHaveBeenCalled()
    expect(onRoomAccessRevoked).not.toHaveBeenCalled()
    expect(invalidateQueries).not.toHaveBeenCalled()
    expect(queryClient.getQueryState(["chats"])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["chats", ROOM])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(["messages", ROOM])?.isInvalidated).toBe(false)
    expect(mocks.logError).toHaveBeenCalledWith(
      "[WebSocket] Server error:",
      expect.objectContaining({ code: "room_access_revoked" })
    )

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
