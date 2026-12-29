import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query"
import { type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ post: vi.fn(), logError: vi.fn() }))
vi.mock("@/api/client", () => ({ default: { post: mocks.post } }))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import {
  useChatWebSocket,
  WebSocketProvider,
  type UseChatWebSocketOptions,
} from "../useChatWebSocket"
import { clearReplayCheckpoints, writeReplayCheckpoint } from "../chatReplayCheckpoints"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"

const ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const OTHER_ROOM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
class Socket {
  static OPEN = 1
  static CLOSED = 3
  static instances: Socket[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  sent: string[] = []
  constructor(_url: string) {
    Socket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(data)
  }
  open() {
    this.readyState = Socket.OPEN
    this.onopen?.()
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent)
  }
  close(code = 1000) {
    this.readyState = Socket.CLOSED
    this.onclose?.({ code } as CloseEvent)
  }
}
type Join = {
  type: string
  room: string
  resume_token?: string
  payload?: { admission_nonce: string }
}
const joins = (socket: Socket): Join[] =>
  socket.sent.map((line) => JSON.parse(line) as Join).filter((frame) => frame.type === "join")
const ack = (join: Join) => ({
  type: "room_admitted",
  room: join.room,
  nonce: join.payload!.admission_nonce,
})
const resync = (room: string) => ({ queryKey: ["messages", room], refetchType: "active" })
const resyncsOf = (invalidate: { mock: { calls: unknown[][] } }, room: string) =>
  invalidate.mock.calls.filter(
    ([filters]) => JSON.stringify(filters) === JSON.stringify(resync(room))
  ).length
const drain = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

beforeEach(() => {
  Socket.instances = []
  vi.stubGlobal("WebSocket", Socket)
  mocks.post.mockResolvedValue({ data: { ticket: "synthetic", expires_in: 15 } })
  clearReplayCheckpoints("user-a")
})
afterEach(() => {
  cleanup()
  clearReplayCheckpoints("user-a")
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function connect(options: UseChatWebSocketOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidate = vi.spyOn(queryClient, "invalidateQueries")
  const cancel = vi.spyOn(queryClient, "cancelQueries")
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider>{children}</WebSocketProvider>
    </QueryClientProvider>
  )
  const hook = renderHook((props: UseChatWebSocketOptions) => useChatWebSocket(props), {
    wrapper,
    initialProps: { currentUserId: "user-a", ...options },
  })
  await waitFor(() => expect(Socket.instances).toHaveLength(1))
  const socket = Socket.instances[0]!
  act(() => socket.open())
  return { ...hook, socket, invalidate, cancel, queryClient }
}

describe("room admission hook", () => {
  it("sends one join, accepts only a matching ACK, then resyncs that room's history once", async () => {
    const session = await connect()
    act(() => session.result.current.sendJoin(ROOM))
    expect(session.result.current.isConnected).toBe(true)
    expect(session.socket.sent).toHaveLength(1)
    const join = joins(session.socket)[0]!
    expect(join).toEqual({
      type: "join",
      room: ROOM,
      payload: { admission_nonce: expect.stringMatching(/^[a-f0-9]{32}$/) },
    })
    expect(session.invalidate).not.toHaveBeenCalled()
    act(() => session.socket.receive(ack(join)))
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
    await drain()
    // A message published between the join frame and its commit was never sent to
    // this socket, so the confirmed join asks for the room's history once.
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
    expect(session.cancel).not.toHaveBeenCalled()
  })

  it("keeps legacy server paths immediate without inferring admission", async () => {
    const oldHub = await connect()
    act(() => oldHub.result.current.sendJoin(ROOM))
    expect(joins(oldHub.socket)[0]?.payload?.admission_nonce).toMatch(/^[a-f0-9]{32}$/)
    await drain()
    expect(oldHub.result.current.isConnected).toBe(true)
    expect(oldHub.invalidate).not.toHaveBeenCalled()
  })

  it("rejects wrong, wrapped, duplicate, and stale same-room attempts", async () => {
    const { result, socket, invalidate } = await connect()
    act(() => result.current.sendJoin(ROOM))
    const old = joins(socket)[0]!
    act(() => result.current.sendJoin(ROOM))
    const current = joins(socket)[1]!
    expect(current.payload?.admission_nonce).not.toBe(old.payload?.admission_nonce)
    act(() => {
      socket.receive(ack(old))
      socket.receive({ ...ack(current), room: OTHER_ROOM })
      socket.receive({ ...ack(current), nonce: "e".repeat(32) })
      socket.receive({ type: "broadcast", payload: ack(current) })
    })
    // Rejected frames never touch the cache.
    expect(invalidate).not.toHaveBeenCalled()
    act(() => socket.receive(ack(current)))
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith(resync(ROOM))
    act(() => socket.receive(ack(current)))
    expect(invalidate).toHaveBeenCalledTimes(1)
    await drain()
    // A repeated ACK for the same join is one resync, not two.
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith(resync(ROOM))
  })

  it("rejects queued ACKs after leave or socket replacement", async () => {
    const session = await connect()
    act(() => session.result.current.sendJoin(ROOM))
    const first = joins(session.socket)[0]!
    const staleMessage = session.socket.onmessage!
    act(() => {
      session.result.current.sendLeave(ROOM)
      session.socket.receive(ack(first))
    })
    expect(session.invalidate).not.toHaveBeenCalled()
    act(() => {
      session.socket.close()
      session.result.current.sendJoin(ROOM)
      window.dispatchEvent(new Event("online"))
    })
    await waitFor(() => expect(Socket.instances).toHaveLength(2))
    const replacement = Socket.instances[1]!
    act(() => replacement.open())
    const next = joins(replacement)[0]!
    session.invalidate.mockClear()
    act(() => staleMessage({ data: JSON.stringify(ack(first)) } as MessageEvent))
    expect(session.invalidate).not.toHaveBeenCalled()
    act(() => replacement.receive(ack(next)))
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
  })

  it("retires admitted state on same-user rotation and does not claim the new session on its old socket", async () => {
    const session = await connect()
    act(() => session.result.current.sendJoin(ROOM))
    const old = joins(session.socket)[0]!
    act(() => session.socket.receive(ack(old)))
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
    session.invalidate.mockClear()
    act(() => invalidateSessionEpoch())
    act(() => {
      session.socket.receive(ack(old))
      session.result.current.sendJoin(ROOM)
    })
    expect(joins(session.socket)[1]).toEqual({ type: "join", room: ROOM })
    expect(session.invalidate).not.toHaveBeenCalled()
    act(() => {
      session.socket.close()
      window.dispatchEvent(new Event("online"))
    })
    await waitFor(() => expect(Socket.instances).toHaveLength(2))
    const replacement = Socket.instances[1]!
    act(() => replacement.open())
    const current = joins(replacement)[0]!
    session.invalidate.mockClear()
    act(() => replacement.receive(ack(current)))
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
  })

  it("binds room comparison byte-for-byte and rejects a different cross-tab generation", async () => {
    const session = await connect()
    const upper = ROOM.toUpperCase()
    act(() => session.result.current.sendJoin(upper))
    const join = joins(session.socket)[0]!
    act(() => session.socket.receive({ ...ack(join), room: ROOM }))
    expect(session.invalidate).not.toHaveBeenCalled()
    const key = "ecosystem.session.generation.v1"
    const old = localStorage.getItem(key)
    try {
      localStorage.setItem(key, JSON.stringify({ nonce: "synthetic-new-generation", hash: null }))
      act(() => session.socket.receive(ack(join)))
      expect(session.invalidate).not.toHaveBeenCalled()
    } finally {
      if (old === null) localStorage.removeItem(key)
      else localStorage.setItem(key, old)
    }
    act(() => session.socket.receive(ack(join)))
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(upper))
  })

  it("keeps a resume token top-level and does not equate membership with replay completion", async () => {
    writeReplayCheckpoint("user-a", ROOM, 9, "cursor", ROOM)
    const session = await connect()
    act(() => session.result.current.sendJoin(ROOM))
    const join = joins(session.socket)[0]!
    expect(join).toEqual({
      type: "join",
      room: ROOM,
      resume_token: "cursor",
      payload: { admission_nonce: expect.stringMatching(/^[a-f0-9]{32}$/) },
    })
    act(() => session.socket.receive(ack(join)))
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
    await drain()
    // Admission still proves membership only; the resync is what recovers the gap.
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
  })

  it("retires admitted state on leave and a generic server denial", async () => {
    const session = await connect()
    act(() => session.result.current.sendJoin(ROOM))
    const first = joins(session.socket)[0]!
    act(() => session.socket.receive({ type: "rate_limit_exceeded" }))
    act(() => session.socket.receive(ack(first)))
    expect(session.invalidate).not.toHaveBeenCalled()
    act(() => session.result.current.sendJoin(ROOM))
    const second = joins(session.socket)[1]!
    act(() => session.socket.receive(ack(second)))
    expect(session.invalidate).toHaveBeenCalledTimes(1)
    expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
    session.invalidate.mockClear()
    act(() => session.result.current.sendJoin(ROOM))
    const third = joins(session.socket)[2]!
    act(() => session.result.current.sendLeave(ROOM))
    act(() => session.socket.receive(ack(third)))
    expect(session.invalidate).not.toHaveBeenCalled()
  })

  it("degrades a repeated nonce or invalid legacy room to the original join", async () => {
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((array) => {
      if (!(array instanceof Uint8Array)) throw new Error("unexpected array")
      array.fill(0)
      return array
    })
    const session = await connect()
    act(() => {
      session.result.current.sendJoin(ROOM)
      session.result.current.sendJoin(ROOM)
      session.result.current.sendJoin("legacy-room")
    })
    expect(joins(session.socket)).toEqual([
      { type: "join", room: ROOM, payload: { admission_nonce: "0".repeat(32) } },
      { type: "join", room: ROOM },
      { type: "join", room: "legacy-room" },
    ])
    act(() => session.socket.receive({ type: "room_admitted", room: ROOM, nonce: "0".repeat(32) }))
    expect(session.invalidate).not.toHaveBeenCalled()
  })

  it("degrades safely when randomness fails or the socket nonce budget is exhausted", async () => {
    const session = await connect()
    const random = vi.spyOn(globalThis.crypto, "getRandomValues")
    random.mockImplementationOnce(() => {
      throw new Error("unavailable")
    })
    act(() => session.result.current.sendJoin(ROOM))
    expect(joins(session.socket)[0]).toEqual({ type: "join", room: ROOM })
    for (let index = 0; index < 65; index += 1) act(() => session.result.current.sendJoin(ROOM))
    expect(
      joins(session.socket)
        .slice(1, 65)
        .every((join) => join.payload !== undefined)
    ).toBe(true)
    expect(joins(session.socket)[65]).toEqual({ type: "join", room: ROOM })
  })
})

it("retires admission as soon as the caller disables the socket or changes account", async () => {
  const session = await connect()
  act(() => session.result.current.sendJoin(ROOM))
  const first = joins(session.socket)[0]!
  act(() => session.socket.receive(ack(first)))
  expect(session.invalidate).toHaveBeenCalledTimes(1)
  expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
  act(() => session.result.current.sendJoin(ROOM))
  const pending = joins(session.socket)[1]!
  session.invalidate.mockClear()
  session.rerender({ currentUserId: "user-a", enabled: false })
  act(() => session.socket.receive(ack(pending)))
  expect(session.invalidate).not.toHaveBeenCalled()
  session.rerender({ currentUserId: "user-a", enabled: true })
  act(() => session.socket.receive(ack(pending)))
  expect(session.invalidate).not.toHaveBeenCalled()
  session.rerender({ currentUserId: "user-b", enabled: true })
  act(() => session.socket.receive(ack(pending)))
  expect(session.invalidate).not.toHaveBeenCalled()
})

it("clears matching and unscoped server errors while preserving unrelated admission", async () => {
  const session = await connect()
  act(() => session.result.current.sendJoin(ROOM))
  const first = joins(session.socket)[0]!
  act(() => session.socket.receive({ type: "error", room: OTHER_ROOM, code: "unrelated" }))
  act(() => session.socket.receive(ack(first)))
  expect(resyncsOf(session.invalidate, ROOM)).toBe(1)

  act(() => session.result.current.sendJoin(ROOM))
  const second = joins(session.socket)[1]!
  session.invalidate.mockClear()
  act(() => session.socket.receive({ type: "error", room: ROOM, code: "denied" }))
  act(() => session.socket.receive(ack(second)))
  expect(session.invalidate).not.toHaveBeenCalled()

  act(() => session.result.current.sendJoin(ROOM))
  const third = joins(session.socket)[2]!
  act(() => session.socket.receive({ type: "error", code: "unscoped" }))
  act(() => session.socket.receive(ack(third)))
  expect(session.invalidate).not.toHaveBeenCalled()
})

it("does not accept an acknowledgement after WebSocket.send throws", async () => {
  const session = await connect()
  act(() => session.result.current.sendJoin(ROOM))
  act(() => session.socket.receive(ack(joins(session.socket)[0]!)))
  expect(session.invalidate).toHaveBeenCalledTimes(1)
  session.invalidate.mockClear()
  let failed: Join | undefined
  vi.spyOn(session.socket, "send").mockImplementationOnce((payload) => {
    failed = JSON.parse(payload) as Join
    throw new Error("socket closed during send")
  })
  act(() => session.result.current.sendJoin(ROOM))
  expect(failed?.payload?.admission_nonce).toMatch(/^[0-9a-f]{32}$/)
  act(() => session.socket.receive(ack(failed!)))
  expect(session.invalidate).not.toHaveBeenCalled()
  expect(session.result.current.isConnected).toBe(true)
})

it("drops admission on a cross-tab storage generation event", async () => {
  const session = await connect()
  act(() => session.result.current.sendJoin(ROOM))
  const join = joins(session.socket)[0]!
  const key = "ecosystem.session.generation.v1"
  const previous = localStorage.getItem(key)
  const next = JSON.stringify({ nonce: "synthetic-new-generation", hash: null })
  try {
    localStorage.setItem(key, next)
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue: previous, newValue: next }))
    })
    act(() => session.socket.receive(ack(join)))
    expect(session.invalidate).not.toHaveBeenCalled()
  } finally {
    session.unmount()
    if (previous === null) localStorage.removeItem(key)
    else localStorage.setItem(key, previous)
  }
})

it("keeps a plain join when the session rotates while its nonce is generated", async () => {
  const session = await connect()
  vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementationOnce((array) => {
    if (!(array instanceof Uint8Array)) throw new Error("unexpected array")
    invalidateSessionEpoch()
    return array
  })
  act(() => session.result.current.sendJoin(ROOM))
  expect(joins(session.socket)).toEqual([{ type: "join", room: ROOM }])
  expect(session.invalidate).not.toHaveBeenCalled()
})

it("does not send a join if the owned socket closes during nonce generation", async () => {
  const session = await connect()
  vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementationOnce((array) => {
    window.dispatchEvent(new Event("offline"))
    return array
  })
  act(() => session.result.current.sendJoin(ROOM))
  expect(session.socket.sent).toEqual([])
  expect(session.invalidate).not.toHaveBeenCalled()
  expect(session.result.current.isConnected).toBe(false)
})

it("rejects a stale ACK from another socket even when that socket reused the nonce", async () => {
  vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((array) => {
    if (!(array instanceof Uint8Array)) throw new Error("unexpected array")
    array.fill(7)
    return array
  })
  const session = await connect()
  act(() => session.result.current.sendJoin(ROOM))
  const first = joins(session.socket)[0]!
  const staleMessage = session.socket.onmessage!
  act(() => {
    session.socket.close()
    window.dispatchEvent(new Event("online"))
  })
  await waitFor(() => expect(Socket.instances).toHaveLength(2))
  const replacement = Socket.instances[1]!
  act(() => replacement.open())
  const second = joins(replacement)[0]!
  expect(second.payload?.admission_nonce).toBe(first.payload?.admission_nonce)
  session.invalidate.mockClear()
  act(() => staleMessage({ data: JSON.stringify(ack(first)) } as MessageEvent))
  expect(session.invalidate).not.toHaveBeenCalled()
  act(() => replacement.receive(ack(second)))
  expect(session.invalidate).toHaveBeenCalledTimes(1)
  expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
})

it("preserves a plain join if the authenticated user is unavailable", async () => {
  const session = await connect({ currentUserId: undefined })
  act(() => session.result.current.sendJoin(ROOM))
  expect(joins(session.socket)).toEqual([{ type: "join", room: ROOM }])
  expect(session.invalidate).not.toHaveBeenCalled()
})

it("keeps replay retry correlation on a fresh nonce and never claims replay completion", async () => {
  writeReplayCheckpoint("user-a", ROOM, 9, "cursor", ROOM)
  const session = await connect()
  act(() => session.result.current.sendJoin(ROOM))
  const first = joins(session.socket)[0]!
  act(() => session.socket.receive({ type: "rate_limit_exceeded" }))
  await waitFor(() => expect(joins(session.socket)).toHaveLength(2), { timeout: 2500 })
  const retry = joins(session.socket)[1]!
  expect(retry.resume_token).toBe("cursor")
  expect(retry.payload?.admission_nonce).not.toBe(first.payload?.admission_nonce)
  act(() => session.socket.receive(ack(first)))
  expect(session.invalidate).not.toHaveBeenCalled()
  act(() => session.socket.receive(ack(retry)))
  expect(session.invalidate).toHaveBeenCalledTimes(1)
  expect(session.invalidate).toHaveBeenCalledWith(resync(ROOM))
})

it("does not revive an attempt superseded synchronously while send throws", async () => {
  const session = await connect()
  let failed: Join | undefined
  vi.spyOn(session.socket, "send").mockImplementationOnce((payload) => {
    failed = JSON.parse(payload) as Join
    session.result.current.sendLeave(ROOM)
    throw new Error("synthetic send failure after leave")
  })
  act(() => session.result.current.sendJoin(ROOM))
  expect(failed?.payload?.admission_nonce).toMatch(/^[0-9a-f]{32}$/)
  act(() => session.socket.receive(ack(failed!)))
  expect(session.invalidate).not.toHaveBeenCalled()
  expect(session.socket.sent.map((payload) => JSON.parse(payload))).toEqual([
    { type: "leave", room: ROOM },
  ])
})

type History = { items: { id: string }[]; has_more: boolean; next_cursor: null }
const history = (...ids: string[]): History => ({
  items: ids.map((id) => ({ id })),
  has_more: false,
  next_cursor: null,
})
const deferred = () => {
  let resolve!: (page: History) => void
  const promise = new Promise<History>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const idsOf = (queryClient: QueryClient, room: string) =>
  queryClient.getQueryData<History>(["messages", room])?.items.map((item) => item.id)

// An open chat's history query: each request takes the next scripted answer, the
// way each GET sees the server as it was when that request read it.
function openHistory(
  queryClient: QueryClient,
  room: string,
  answer: (request: number) => Promise<History>
) {
  const signals: AbortSignal[] = []
  const observer = new QueryObserver<History>(queryClient, {
    queryKey: ["messages", room],
    queryFn: ({ signal }) => {
      signals.push(signal)
      return answer(signals.length - 1)
    },
    staleTime: 30_000,
  })
  const unsubscribe = observer.subscribe(() => undefined)
  return { observer, signals, unsubscribe }
}

describe("room admission resync", () => {
  it("without an admission a message published before the join committed never appears", async () => {
    const session = await connect()
    const first = deferred()
    const open = openHistory(session.queryClient, ROOM, () => first.promise)
    act(() => session.result.current.sendJoin(ROOM))
    // The only request read the history before "m2" was published, and no live
    // frame was sent to this socket: nothing brings "m2" in.
    await act(async () => first.resolve(history("m1")))
    await drain()
    expect(idsOf(session.queryClient, ROOM)).toEqual(["m1"])
    expect(open.signals).toHaveLength(1)
    open.unsubscribe()
  })

  it("repeats the history a request began before the join, once it settles, without duplicate rows", async () => {
    const session = await connect()
    const first = deferred()
    const second = deferred()
    const open = openHistory(
      session.queryClient,
      ROOM,
      (request) => [first, second][request]!.promise
    )
    act(() => session.result.current.sendJoin(ROOM))
    act(() => session.socket.receive(ack(joins(session.socket)[0]!)))
    // A request with no data to show is shared with the invalidation, not doubled.
    await drain()
    expect(open.signals).toHaveLength(1)
    // It read the history before "m2" was published, so the settled result is
    // followed by a request that starts after the join committed.
    await act(async () => first.resolve(history("m1")))
    await waitFor(() => expect(open.signals).toHaveLength(2))
    expect(open.signals[1]?.aborted).toBe(false)
    await act(async () => second.resolve(history("m1", "m2")))
    await waitFor(() => expect(idsOf(session.queryClient, ROOM)).toEqual(["m1", "m2"]))
    await drain()
    expect(open.signals).toHaveLength(2)
    open.unsubscribe()
  })

  it("replaces a request that already holds data instead of running two", async () => {
    const session = await connect()
    const stale = deferred()
    const fresh = deferred()
    session.queryClient.setQueryData(["messages", ROOM], history("m1"))
    const open = openHistory(
      session.queryClient,
      ROOM,
      (request) => [stale, fresh][request]!.promise
    )
    await act(async () => {
      void open.observer.refetch()
    })
    expect(open.signals).toHaveLength(1)
    act(() => session.result.current.sendJoin(ROOM))
    act(() => session.socket.receive(ack(joins(session.socket)[0]!)))
    await waitFor(() => expect(open.signals).toHaveLength(2))
    // The earlier request may have read before the join committed: it is cancelled.
    expect(open.signals[0]?.aborted).toBe(true)
    expect(open.signals[1]?.aborted).toBe(false)
    await act(async () => fresh.resolve(history("m1", "m2")))
    await waitFor(() => expect(idsOf(session.queryClient, ROOM)).toEqual(["m1", "m2"]))
    await act(async () => stale.resolve(history("m1")))
    await drain()
    expect(idsOf(session.queryClient, ROOM)).toEqual(["m1", "m2"])
    expect(open.signals).toHaveLength(2)
    open.unsubscribe()
  })

  it("does not repeat a shared request once the room was left", async () => {
    const session = await connect()
    const first = deferred()
    const open = openHistory(session.queryClient, ROOM, () => first.promise)
    act(() => session.result.current.sendJoin(ROOM))
    act(() => session.socket.receive(ack(joins(session.socket)[0]!)))
    act(() => session.result.current.sendLeave(ROOM))
    await act(async () => first.resolve(history("m1")))
    await drain()
    expect(open.signals).toHaveLength(1)
    open.unsubscribe()
  })

  it("only marks a history nobody is looking at stale, and ignores a room it has none for", async () => {
    const session = await connect()
    session.queryClient.setQueryData(["messages", ROOM], history("m1"))
    act(() => session.result.current.sendJoin(ROOM))
    act(() => session.socket.receive(ack(joins(session.socket)[0]!)))
    await drain()
    expect(session.queryClient.getQueryState(["messages", ROOM])).toMatchObject({
      isInvalidated: true,
      fetchStatus: "idle",
    })
    act(() => session.result.current.sendJoin(OTHER_ROOM))
    act(() => session.socket.receive(ack(joins(session.socket)[1]!)))
    await drain()
    expect(session.queryClient.getQueryState(["messages", OTHER_ROOM])).toBeUndefined()
  })

  it("resyncs only the room whose join was confirmed", async () => {
    const session = await connect()
    act(() => session.result.current.sendJoin(ROOM))
    const first = joins(session.socket)[0]!
    act(() => session.result.current.sendJoin(OTHER_ROOM))
    const second = joins(session.socket)[1]!
    act(() => session.socket.receive(ack(first)))
    expect(session.invalidate).not.toHaveBeenCalled()
    act(() => session.socket.receive(ack(second)))
    expect(resyncsOf(session.invalidate, ROOM)).toBe(0)
    expect(resyncsOf(session.invalidate, OTHER_ROOM)).toBe(1)
  })

  it.each([1006, 1013])(
    "resyncs again when the rejoin is confirmed after a %i close",
    async (closeCode) => {
      vi.spyOn(Math, "random").mockReturnValue(0)
      const session = await connect()
      let published = false
      session.queryClient.setQueryData(["messages", ROOM], history("m1"))
      const open = openHistory(session.queryClient, ROOM, () =>
        Promise.resolve(history(...(published ? ["m1", "m2"] : ["m1"])))
      )
      act(() => session.result.current.sendJoin(ROOM))
      act(() => session.socket.receive(ack(joins(session.socket)[0]!)))
      await drain()
      expect(resyncsOf(session.invalidate, ROOM)).toBe(1)

      act(() => session.socket.close(closeCode))
      await waitFor(() => expect(Socket.instances).toHaveLength(2))
      const replacement = Socket.instances[1]!
      act(() => replacement.open())
      const rejoin = joins(replacement)[0]!
      expect(rejoin.room).toBe(ROOM)
      await drain()
      // The reopened socket refreshes on connect, but its join is not committed yet.
      const beforeAck = resyncsOf(session.invalidate, ROOM)
      // "m2" is published while the rejoin is in flight: no frame reaches this socket.
      published = true
      const requestsBeforeAck = open.signals.length
      act(() => replacement.receive(ack(rejoin)))
      expect(resyncsOf(session.invalidate, ROOM)).toBe(beforeAck + 1)
      await waitFor(() => expect(open.signals.length).toBeGreaterThan(requestsBeforeAck))
      await waitFor(() => expect(idsOf(session.queryClient, ROOM)).toEqual(["m1", "m2"]))
      open.unsubscribe()
    }
  )

  it("does not expose admittedRoom from useChatWebSocket", async () => {
    const session = await connect()
    expect("admittedRoom" in session.result.current).toBe(false)
  })
})
