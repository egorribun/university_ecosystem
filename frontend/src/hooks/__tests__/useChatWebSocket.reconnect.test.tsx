import { act, cleanup, render, renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  logError: vi.fn(),
  useAuth: vi.fn(),
  getChats: vi.fn(),
  endExpiredSession: vi.fn(),
}))

vi.mock("@/api/client", () => ({
  default: {
    post: mocks.apiPost,
  },
}))

vi.mock("@/app/logger", () => ({
  logError: mocks.logError,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: mocks.useAuth,
}))

vi.mock("@/api/chat", () => ({
  chatApi: {
    getChats: mocks.getChats,
  },
}))

import { MessengerProvider } from "@/contexts/MessengerContext"
import { useChatWebSocket, WebSocketProvider } from "../useChatWebSocket"

type TicketResponse = { data: { ticket: string; expires_in: number } }

const EXPECTED_BACKOFF_DELAYS = [
  500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 15_000,
] as const
const MAX_BACKOFF_DELAY_MS = 15_000
const HEARTBEAT_NONCE_PATTERN = /^[0-9a-f]{32}$/

class ScriptedWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: ScriptedWebSocket[] = []

  readonly url: string
  readyState = ScriptedWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent<string>) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null

  constructor(url: string) {
    this.url = url
    ScriptedWebSocket.instances.push(this)
  }

  open() {
    this.readyState = ScriptedWebSocket.OPEN
    this.onopen?.()
  }

  receive(data: string) {
    this.onmessage?.({ data } as MessageEvent<string>)
  }

  send = vi.fn<(data: string) => void>()

  close = vi.fn((code = 1000, reason = "") => {
    this.readyState = ScriptedWebSocket.CLOSED
    this.onclose?.({ code, reason } as CloseEvent)
  })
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

function getLatestSocket(): ScriptedWebSocket {
  const socket = ScriptedWebSocket.instances.at(-1)
  if (!socket) {
    throw new Error("Expected a WebSocket instance to exist")
  }
  return socket
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function advanceTimersBy(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function createHookWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const HookWrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider>{children}</WebSocketProvider>
    </QueryClientProvider>
  )
  HookWrapper.displayName = "ReconnectTestWrapper"
  return HookWrapper
}

function renderMessengerProvider() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider>
        <MessengerProvider>{null}</MessengerProvider>
      </WebSocketProvider>
    </QueryClientProvider>
  )
}

function setOnlineState(isOnline: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: isOnline,
  })
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  window.sessionStorage.clear()
  setOnlineState(true)
  setVisibilityState("visible")
  vi.useFakeTimers({ now: Date.UTC(2026, 7, 25, 12) })
  vi.spyOn(Math, "random").mockReturnValue(0.5)
  ScriptedWebSocket.instances = []
  vi.stubGlobal("WebSocket", ScriptedWebSocket)
  mocks.apiPost.mockResolvedValue({ data: { ticket: "mock-ticket", expires_in: 15 } })
  mocks.getChats.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  mocks.useAuth.mockReturnValue({
    isAuth: true,
    user: { id: "user-1" },
    endExpiredSession: mocks.endExpiredSession,
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  setOnlineState(true)
  setVisibilityState("visible")
})

describe("useChatWebSocket reconnection and ticket handling", () => {
  it("calls onAuthError once and stops retrying when ticket request returns 401", async () => {
    const onAuthError = vi.fn()
    mocks.apiPost.mockRejectedValueOnce({ response: { status: 401 } })

    renderHook(() => useChatWebSocket({ enabled: true, onAuthError }), {
      wrapper: createHookWrapper(),
    })
    await flushMicrotasks()

    expect(onAuthError).toHaveBeenCalledTimes(1)
    expect(ScriptedWebSocket.instances).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)

    await advanceTimersBy(60_000)

    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
    expect(onAuthError).toHaveBeenCalledTimes(1)
  })

  it("does not call onAuthError and stops retrying when ticket request returns 403", async () => {
    const onAuthError = vi.fn()
    mocks.apiPost.mockRejectedValueOnce({ response: { status: 403 } })

    renderHook(() => useChatWebSocket({ enabled: true, onAuthError }), {
      wrapper: createHookWrapper(),
    })
    await flushMicrotasks()

    expect(onAuthError).not.toHaveBeenCalled()
    expect(ScriptedWebSocket.instances).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)

    await advanceTimersBy(60_000)

    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
    expect(onAuthError).not.toHaveBeenCalled()
  })

  it("does not call onAuthError when a 401 ticket response arrives after going offline", async () => {
    const onAuthError = vi.fn()
    const ticketRequest = createDeferred<TicketResponse>()
    mocks.apiPost.mockReturnValueOnce(ticketRequest.promise)

    renderHook(() => useChatWebSocket({ enabled: true, onAuthError }), {
      wrapper: createHookWrapper(),
    })
    await flushMicrotasks()
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)

    act(() => {
      window.dispatchEvent(new Event("offline"))
    })
    ticketRequest.reject({ response: { status: 401 } })
    await flushMicrotasks()

    expect(onAuthError).not.toHaveBeenCalled()
    expect(ScriptedWebSocket.instances).toHaveLength(0)
  })

  it("does not call onAuthError when a 401 ticket response arrives after unmount", async () => {
    const onAuthError = vi.fn()
    const ticketRequest = createDeferred<TicketResponse>()
    mocks.apiPost.mockReturnValueOnce(ticketRequest.promise)

    const { unmount } = renderHook(() => useChatWebSocket({ enabled: true, onAuthError }), {
      wrapper: createHookWrapper(),
    })
    await flushMicrotasks()
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)

    act(() => {
      unmount()
    })
    ticketRequest.reject({ response: { status: 401 } })
    await flushMicrotasks()

    expect(onAuthError).not.toHaveBeenCalled()
    expect(ScriptedWebSocket.instances).toHaveLength(0)
  })

  it("backs off on repeated 503 errors and keeps retrying until connected", async () => {
    const onAuthError = vi.fn()
    mocks.apiPost.mockRejectedValue({ response: { status: 503 } })

    const { result } = renderHook(() => useChatWebSocket({ enabled: true, onAuthError }), {
      wrapper: createHookWrapper(),
    })
    await flushMicrotasks()
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)

    for (let index = 0; index < EXPECTED_BACKOFF_DELAYS.length; index += 1) {
      const delay = EXPECTED_BACKOFF_DELAYS[index]!
      await advanceTimersBy(delay - 1)
      expect(mocks.apiPost).toHaveBeenCalledTimes(index + 1)
      await advanceTimersBy(1)
      expect(mocks.apiPost).toHaveBeenCalledTimes(index + 2)
    }

    // Attempts 11 and 12 still fail with 503 and wait the longest backoff delay.
    await advanceTimersBy(MAX_BACKOFF_DELAY_MS - 1)
    expect(mocks.apiPost).toHaveBeenCalledTimes(11)
    await advanceTimersBy(1)
    expect(mocks.apiPost).toHaveBeenCalledTimes(12)

    await advanceTimersBy(MAX_BACKOFF_DELAY_MS - 1)
    expect(mocks.apiPost).toHaveBeenCalledTimes(12)
    await advanceTimersBy(1)
    expect(mocks.apiPost).toHaveBeenCalledTimes(13)

    // Attempt 14 succeeds and connects.
    mocks.apiPost.mockResolvedValueOnce({
      data: { ticket: "recovered-ticket", expires_in: 15 },
    })
    await advanceTimersBy(MAX_BACKOFF_DELAY_MS - 1)
    expect(mocks.apiPost).toHaveBeenCalledTimes(13)
    await advanceTimersBy(1)
    expect(mocks.apiPost).toHaveBeenCalledTimes(14)

    expect(onAuthError).not.toHaveBeenCalled()
    expect(ScriptedWebSocket.instances).toHaveLength(1)
    const socket = getLatestSocket()
    expect(socket.url).toContain("recovered-ticket")

    act(() => {
      socket.open()
    })
    expect(result.current.isConnected).toBe(true)
  })

  it("backs off on repeated 1006 closes and keeps retrying until open", async () => {
    const { result } = renderHook(() => useChatWebSocket({ enabled: true }), {
      wrapper: createHookWrapper(),
    })
    await flushMicrotasks()
    expect(ScriptedWebSocket.instances).toHaveLength(1)

    for (let index = 0; index < EXPECTED_BACKOFF_DELAYS.length; index += 1) {
      const delay = EXPECTED_BACKOFF_DELAYS[index]!
      act(() => {
        getLatestSocket().close(1006)
      })
      await advanceTimersBy(delay - 1)
      expect(ScriptedWebSocket.instances).toHaveLength(index + 1)
      await advanceTimersBy(1)
      expect(ScriptedWebSocket.instances).toHaveLength(index + 2)
    }

    // Attempts 11, 12, and 13 close with 1006 and keep waiting the longest backoff delay.
    for (const expectedCount of [11, 12, 13]) {
      act(() => {
        getLatestSocket().close(1006)
      })
      await advanceTimersBy(MAX_BACKOFF_DELAY_MS - 1)
      expect(ScriptedWebSocket.instances).toHaveLength(expectedCount)
      await advanceTimersBy(1)
      expect(ScriptedWebSocket.instances).toHaveLength(expectedCount + 1)
    }

    const recoveredSocket = getLatestSocket()
    act(() => {
      recoveredSocket.open()
    })
    expect(result.current.isConnected).toBe(true)
  })

  it("cancels a scheduled retry when going offline and reconnects when back online", async () => {
    mocks.apiPost.mockRejectedValueOnce({ response: { status: 503 } })

    const { result } = renderHook(() => useChatWebSocket({ enabled: true }), {
      wrapper: createHookWrapper(),
    })
    await flushMicrotasks()
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)

    act(() => {
      window.dispatchEvent(new Event("offline"))
    })

    expect(result.current.tooManyTabs).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    await advanceTimersBy(60_000)
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)

    mocks.apiPost.mockResolvedValueOnce({
      data: { ticket: "online-ticket", expires_in: 15 },
    })
    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    await flushMicrotasks()

    expect(mocks.apiPost).toHaveBeenCalledTimes(2)
    expect(ScriptedWebSocket.instances).toHaveLength(1)
    act(() => {
      getLatestSocket().open()
    })
    expect(result.current.isConnected).toBe(true)
  })

  it("keeps tooManyTabs active until a heartbeat pong matches the ping nonce", async () => {
    const { result } = renderHook(() => useChatWebSocket({ enabled: true }), {
      wrapper: createHookWrapper(),
    })
    await flushMicrotasks()

    const firstSocket = getLatestSocket()
    act(() => {
      firstSocket.open()
    })
    expect(result.current.isConnected).toBe(true)
    expect(result.current.tooManyTabs).toBe(false)

    act(() => {
      firstSocket.close(1008, "max connections per user reached")
    })
    expect(result.current.isConnected).toBe(false)
    expect(result.current.tooManyTabs).toBe(true)

    await advanceTimersBy(500)
    expect(ScriptedWebSocket.instances).toHaveLength(2)

    const secondSocket = getLatestSocket()
    act(() => {
      secondSocket.open()
    })
    expect(result.current.isConnected).toBe(false)
    expect(result.current.tooManyTabs).toBe(true)

    const rawPing = secondSocket.send.mock.calls[0]?.[0]
    if (typeof rawPing !== "string") {
      throw new Error("Expected heartbeat ping frame")
    }
    const ping = JSON.parse(rawPing) as { type: string; nonce: string }
    expect(ping.type).toBe("heartbeat_ping")
    expect(ping.nonce).toMatch(HEARTBEAT_NONCE_PATTERN)

    const wrongNonce = ping.nonce.startsWith("0")
      ? `1${ping.nonce.slice(1)}`
      : `0${ping.nonce.slice(1)}`
    act(() => {
      secondSocket.receive(JSON.stringify({ type: "heartbeat_pong", nonce: wrongNonce }))
    })
    expect(result.current.isConnected).toBe(false)
    expect(result.current.tooManyTabs).toBe(true)

    act(() => {
      secondSocket.receive(JSON.stringify({ type: "heartbeat_pong", nonce: ping.nonce }))
    })
    expect(result.current.isConnected).toBe(true)
    expect(result.current.tooManyTabs).toBe(false)
  })
})

describe("MessengerProvider ticket auth error integration", () => {
  it("calls endExpiredSession once when ticket request returns 401", async () => {
    mocks.apiPost.mockRejectedValueOnce({ response: { status: 401 } })

    renderMessengerProvider()
    await flushMicrotasks()

    expect(mocks.endExpiredSession).toHaveBeenCalledTimes(1)
  })

  it("does not call endExpiredSession when ticket request returns 403", async () => {
    mocks.apiPost.mockRejectedValueOnce({ response: { status: 403 } })

    renderMessengerProvider()
    await flushMicrotasks()

    expect(mocks.endExpiredSession).not.toHaveBeenCalled()
  })
})
