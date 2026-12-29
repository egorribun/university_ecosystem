import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useEffect, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MessengerProvider } from "@/contexts/MessengerContext"
import { useMessenger } from "@/contexts/MessengerContextCore"
import { WebSocketProvider } from "@/hooks/useChatWebSocket"
import type { Chat, Message, MessagesListResponse } from "@/api/chat"
import { useMessengerController } from "@/hooks/features/useMessengerController"

const mocks = vi.hoisted(() => ({
  chatId: "chat-current",
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getMessages: vi.fn(),
    sendMessage: vi.fn(),
    markRead: vi.fn(),
    createChat: vi.fn(),
    createGroup: vi.fn(),
    forwardMessages: vi.fn(),
    renameChat: vi.fn(),
    clearChat: vi.fn(),
    deleteChat: vi.fn(),
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
    getReactors: vi.fn(),
    sendTyping: vi.fn(),
    renameGroup: vi.fn(),
    addParticipant: vi.fn(),
    removeParticipant: vi.fn(),
  },
  ticketPost: vi.fn(),
  navigate: vi.fn(),
  user: {
    id: "user-1",
    email: "user@example.test",
    full_name: "Current User",
    avatar_url: null,
    is_active: true,
    role: "student",
  },
}))

vi.mock("@/api/chat", () => ({ chatApi: mocks.chatApi }))
vi.mock("@/api/client", () => ({
  default: {
    post: mocks.ticketPost,
    get: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, isAuth: true, loading: false }),
}))
vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ chatId: mocks.chatId }),
  useNavigate: () => mocks.navigate,
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))

class ControlledWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: ControlledWebSocket[] = []

  readyState = ControlledWebSocket.CONNECTING
  onopen: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  readonly sent: string[] = []

  constructor(readonly url: string) {
    ControlledWebSocket.instances.push(this)
  }

  send(data: string) {
    if (this.readyState !== ControlledWebSocket.OPEN) throw new Error("socket is not open")
    this.sent.push(data)
  }

  open() {
    this.readyState = ControlledWebSocket.OPEN
    this.onopen?.(new Event("open"))
  }

  loseConnection(code = 1006) {
    this.readyState = ControlledWebSocket.CLOSED
    this.onclose?.({ code, reason: "network interruption", wasClean: false } as CloseEvent)
  }

  close(code = 1000, reason = "") {
    if (this.readyState === ControlledWebSocket.CLOSED) return
    this.readyState = ControlledWebSocket.CLOSED
    this.onclose?.({ code, reason, wasClean: true } as CloseEvent)
  }
}

const chat: Chat = {
  id: "chat-current",
  participants: [
    { id: "user-1", full_name: "Current User" } as Chat["participants"][number],
    { id: "peer-1", full_name: "Peer" } as Chat["participants"][number],
  ],
  unread_count: 0,
  created_at: "2026-10-22T12:00:00.000Z",
  updated_at: "2026-10-22T12:00:00.000Z",
}

const initialMessage: Message = {
  id: "msg-before-disconnect",
  chat_id: chat.id,
  sender_id: "peer-1",
  content: "Before interruption",
  created_at: "2026-10-22T12:01:00.000Z",
  read_status: false,
  attachments: [],
}
const missedMessage: Message = {
  id: "msg-delivered-by-rest",
  chat_id: chat.id,
  sender_id: "peer-1",
  content: "Sent while disconnected",
  created_at: "2026-10-22T12:02:00.000Z",
  read_status: false,
  attachments: [],
}

let exposeMissedMessage = false
let isTransportConnected = false
let observedAdmittedRoom: string | null = null
let originalWebSocket: PropertyDescriptor | undefined
let originalOnline: PropertyDescriptor | undefined

function ConnectionProbe() {
  const { isConnected, admittedRoom } = useMessenger()
  useEffect(() => {
    isTransportConnected = isConnected
    observedAdmittedRoom = admittedRoom ?? null
  }, [isConnected, admittedRoom])
  return null
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, staleTime: 0 },
      mutations: { retry: false },
    },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <WebSocketProvider>
          <MessengerProvider>
            <ConnectionProbe />
            {children}
          </MessengerProvider>
        </WebSocketProvider>
      </QueryClientProvider>
    )
  }
}

const framesOfType = (socket: ControlledWebSocket, type: string) =>
  socket.sent
    .map(
      (value) =>
        JSON.parse(value) as { type: string; room?: string; payload?: { admission_nonce: string } }
    )
    .filter((frame) => frame.type === type)

beforeEach(() => {
  mocks.chatId = "chat-current"
  exposeMissedMessage = false
  isTransportConnected = false
  observedAdmittedRoom = null
  ControlledWebSocket.instances = []
  originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")
  originalOnline = Object.getOwnPropertyDescriptor(navigator, "onLine")
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: ControlledWebSocket,
  })
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
  vi.spyOn(Math, "random").mockReturnValue(0)

  mocks.ticketPost.mockResolvedValue({ data: { ticket: "single-use-test-ticket", expires_in: 15 } })
  mocks.chatApi.getChats.mockResolvedValue({ items: [chat], has_more: false, next_cursor: null })
  mocks.chatApi.getMessages.mockImplementation(async (): Promise<MessagesListResponse> => ({
    items: exposeMissedMessage ? [initialMessage, missedMessage] : [initialMessage],
    has_more: false,
    next_cursor: null,
  }))
  mocks.chatApi.getChat.mockResolvedValue(chat)
  mocks.chatApi.sendMessage.mockResolvedValue({ ...initialMessage, id: "msg-sent" })
  mocks.chatApi.markRead.mockResolvedValue({ success: true })
  mocks.chatApi.createChat.mockResolvedValue(chat)
  mocks.chatApi.clearChat.mockResolvedValue({ status: "ok" })
  mocks.chatApi.deleteChat.mockResolvedValue({ status: "ok" })
  mocks.chatApi.editMessage.mockResolvedValue({ status: "ok" })
  mocks.chatApi.deleteMessage.mockResolvedValue({ status: "ok" })
  mocks.chatApi.addReaction.mockResolvedValue({ status: "ok" })
  mocks.chatApi.removeReaction.mockResolvedValue({ status: "ok" })
  mocks.chatApi.getReactors.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (originalOnline) Object.defineProperty(navigator, "onLine", originalOnline)
  else Reflect.deleteProperty(navigator, "onLine")
  if (originalWebSocket) {
    Object.defineProperty(globalThis, "WebSocket", originalWebSocket)
  } else {
    Reflect.deleteProperty(globalThis, "WebSocket")
  }
})

describe("MessengerProvider + controller + WebSocket reconnect", () => {
  it("clears the disconnected room, rejoins the current chat once, and refetches messages missed during downtime", async () => {
    const { result } = renderHook(() => useMessengerController(), { wrapper: createWrapper() })

    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
    const firstSocket = ControlledWebSocket.instances[0]!
    await act(async () => {
      firstSocket.open()
      await Promise.resolve()
    })
    await waitFor(() => expect(isTransportConnected).toBe(true))
    await waitFor(() =>
      expect(result.current.messages.map((message) => message.id)).toContain(initialMessage.id)
    )
    const initialFetchCount = mocks.chatApi.getMessages.mock.calls.length
    expect(initialFetchCount).toBeGreaterThan(0)
    const initialJoins = framesOfType(firstSocket, "join")
    expect(initialJoins.length).toBeGreaterThan(0)
    expect(initialJoins.every((frame) => frame.room === chat.id)).toBe(true)

    exposeMissedMessage = true
    await act(async () => {
      firstSocket.loseConnection()
      await Promise.resolve()
    })
    await waitFor(() => expect(isTransportConnected).toBe(false))
    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(2))
    const reconnectSocket = ControlledWebSocket.instances[1]!
    await act(async () => {
      reconnectSocket.open()
      await Promise.resolve()
    })

    await waitFor(() => expect(isTransportConnected).toBe(true))
    await waitFor(() =>
      expect(result.current.messages.map((message) => message.id)).toContain(missedMessage.id)
    )

    const reconnectJoins = framesOfType(reconnectSocket, "join")
    expect(reconnectJoins).toEqual([{ type: "join", room: chat.id }])
    const reconnectFetches = mocks.chatApi.getMessages.mock.calls.slice(initialFetchCount)
    expect(reconnectFetches.some(([chatId]) => chatId === chat.id)).toBe(true)
  })
})

it("recovers missed messages after disabled replay rejects the saved cursor", async () => {
  const { clearReplayCheckpoints, peekReplayCheckpoint, writeReplayCheckpoint } =
    await import("@/hooks/chatReplayCheckpoints")
  const { withExpectedConsole } = await import("@/tests/strictConsole")
  const session = renderHook(
    () => ({ controller: useMessengerController(), messenger: useMessenger() }),
    { wrapper: createWrapper() }
  )
  try {
    // Core-NATS mode rejects the old stream token but retains authorized live membership.
    writeReplayCheckpoint(mocks.user.id, chat.id, 12, "saved-cursor", chat.id)
    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
    const socket = ControlledWebSocket.instances[0]!
    await act(async () => {
      socket.open()
      await Promise.resolve()
    })
    await waitFor(() => expect(isTransportConnected).toBe(true))
    await waitFor(() =>
      expect(session.result.current.controller.messages.map(({ id }) => id)).toEqual([
        initialMessage.id,
      ])
    )
    expect(framesOfType(socket, "join")).toContainEqual({
      type: "join",
      room: chat.id,
      resume_token: "saved-cursor",
    })
    expect(peekReplayCheckpoint(mocks.user.id, chat.id)).toEqual({
      sequence: 12,
      resumeToken: "saved-cursor",
    })
    const initialFetchCount = mocks.chatApi.getMessages.mock.calls.length
    expect(initialFetchCount).toBeGreaterThan(0)

    // No reconnect or explicit refetch: the real parsed server error must cause recovery.
    exposeMissedMessage = true
    await withExpectedConsole(
      "error",
      (args) => {
        expect(args).toStrictEqual([
          "[WebSocket] Server error:",
          {
            type: "error",
            room: chat.id,
            code: "invalid_resume_token",
            detail: "resume token is invalid or expired",
          },
        ])
        return true
      },
      () =>
        act(async () => {
          socket.onmessage?.({
            data: JSON.stringify({
              type: "error",
              room: chat.id,
              code: "invalid_resume_token",
              detail: "resume token is invalid or expired",
            }),
          } as MessageEvent)
          await Promise.resolve()
        }),
      1
    )
    await waitFor(() =>
      expect(session.result.current.controller.messages.map(({ id }) => id)).toEqual([
        initialMessage.id,
        missedMessage.id,
      ])
    )
    expect(
      session.result.current.controller.messages.filter(({ id }) => id === missedMessage.id)
    ).toHaveLength(1)
    expect(
      session.result.current.controller.messages.find(({ id }) => id === missedMessage.id)?.text
    ).toBe(missedMessage.content)
    expect(mocks.chatApi.getMessages.mock.calls.slice(initialFetchCount)).toContainEqual([
      chat.id,
      undefined,
      50,
      expect.any(AbortSignal),
    ])
    expect(peekReplayCheckpoint(mocks.user.id, chat.id)).toBeUndefined()
    expect(ControlledWebSocket.instances).toEqual([socket])
    expect(socket.readyState).toBe(ControlledWebSocket.OPEN)
    expect(isTransportConnected).toBe(true)

    act(() => session.result.current.messenger.sendJoin(chat.id))
    expect(framesOfType(socket, "join").at(-1)).toEqual({ type: "join", room: chat.id })
  } finally {
    try {
      clearReplayCheckpoints(mocks.user.id)
    } finally {
      session.unmount()
    }
  }
})

it("reconciles a delivered replay record and a REST-only tail after an untyped close", async () => {
  const { clearReplayCheckpoints, peekReplayCheckpoint, writeReplayCheckpoint } =
    await import("@/hooks/chatReplayCheckpoints")
  const { useQueryClient } = await import("@tanstack/react-query")
  const room = "8ef3bb0c-a893-4f74-bdb4-01544a532626"
  const peer = "cd9e5849-6db6-4262-b4f0-f93159139a9a"
  const replayChat: Chat = {
    ...chat,
    id: room,
    participants: [chat.participants[0]!, { ...chat.participants[1]!, id: peer }],
  }
  const delivered: Message = {
    ...initialMessage,
    id: "c55bed91-a163-4b4b-b08a-92f62af2459e",
    chat_id: room,
    sender_id: peer,
    content: "Delivered before the replay failed",
  }
  const missingTail: Message = {
    ...missedMessage,
    id: "0612629c-b7fd-4a8a-b1a3-1c1e78f594ca",
    chat_id: room,
    sender_id: peer,
    content: "Recovered only through REST",
  }
  const recoveredPage: MessagesListResponse = {
    items: [delivered, missingTail],
    has_more: false,
    next_cursor: null,
  }
  let resolveRecovery!: (page: MessagesListResponse) => void
  const recovery = new Promise<MessagesListResponse>((resolve) => {
    resolveRecovery = resolve
  })
  let recovering = false
  let recoveryRequested = false
  mocks.chatId = room
  mocks.chatApi.getChats.mockResolvedValue({
    items: [replayChat],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockResolvedValue(replayChat)
  mocks.chatApi.getMessages.mockImplementation(async (): Promise<MessagesListResponse> => {
    if (recovering) {
      recoveryRequested = true
      return recovery
    }
    return { items: [], has_more: false, next_cursor: null }
  })
  clearReplayCheckpoints(mocks.user.id)
  const session = renderHook(
    () => ({ controller: useMessengerController(), queryClient: useQueryClient() }),
    { wrapper: createWrapper() }
  )
  try {
    writeReplayCheckpoint(mocks.user.id, room, 9, "resume-before-delivery", room)
    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
    const firstSocket = ControlledWebSocket.instances[0]!
    await act(async () => {
      firstSocket.open()
      await Promise.resolve()
    })
    await waitFor(() => expect(isTransportConnected).toBe(true))
    await waitFor(() => expect(session.result.current.controller.messagesLoading).toBe(false))
    expect(session.result.current.controller.messages).toEqual([])
    expect(framesOfType(firstSocket, "join")).toContainEqual({
      type: "join",
      room,
      resume_token: "resume-before-delivery",
      payload: { admission_nonce: expect.stringMatching(/^[0-9a-f]{32}$/) },
    })

    // These UUID fields cross the real parser; the client treats the server's
    // resume token as opaque, rather than verifying its producer-side signature.
    await act(async () => {
      firstSocket.onmessage?.({
        data: JSON.stringify({
          type: "new_message",
          room,
          seq: 10,
          resume_token: "resume-after-delivery",
          replayed: true,
          payload: { type: "new_message", chat_id: room, message: delivered },
        }),
      } as MessageEvent)
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(
        session.result.current.controller.messages.map(({ id, text }) => ({ id, text }))
      ).toEqual([{ id: delivered.id, text: delivered.content }])
    )
    const deliveredCache = session.result.current.queryClient.getQueryData<MessagesListResponse>([
      "messages",
      room,
    ])
    expect(deliveredCache?.items).toEqual([delivered])
    expect(peekReplayCheckpoint(mocks.user.id, room)).toEqual({
      sequence: 10,
      resumeToken: "resume-after-delivery",
    })
    const beforeReconnectFetches = mocks.chatApi.getMessages.mock.calls.length

    // Model the isolated untyped peer closure, not a replay error frame or a
    // reserved policy/shutdown close. The actual Go peer proof is separate.
    recovering = true
    await act(async () => {
      firstSocket.loseConnection(1006)
      await Promise.resolve()
    })
    await waitFor(() => expect(isTransportConnected).toBe(false))
    expect(peekReplayCheckpoint(mocks.user.id, room)).toEqual({
      sequence: 10,
      resumeToken: "resume-after-delivery",
    })
    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(2))
    const replacement = ControlledWebSocket.instances[1]!
    await act(async () => {
      replacement.open()
      await Promise.resolve()
    })
    await waitFor(() => expect(isTransportConnected).toBe(true))
    await waitFor(() => expect(recoveryRequested).toBe(true))
    expect(framesOfType(replacement, "join")).toEqual([
      {
        type: "join",
        room,
        resume_token: "resume-after-delivery",
        payload: { admission_nonce: expect.stringMatching(/^[0-9a-f]{32}$/) },
      },
    ])
    expect(session.result.current.controller.messages.map(({ id }) => id)).toEqual([delivered.id])

    await act(async () => {
      resolveRecovery(recoveredPage)
      await recovery
    })
    await waitFor(() =>
      expect(
        session.result.current.controller.messages.map(({ id, text }) => ({ id, text }))
      ).toEqual([
        { id: delivered.id, text: delivered.content },
        { id: missingTail.id, text: missingTail.content },
      ])
    )
    const cached = session.result.current.queryClient.getQueryData<MessagesListResponse>([
      "messages",
      room,
    ])
    expect(cached?.items.map(({ id }) => id)).toEqual([delivered.id, missingTail.id])
    for (const id of [delivered.id, missingTail.id]) {
      expect(
        session.result.current.controller.messages.filter((message) => message.id === id)
      ).toHaveLength(1)
      expect(cached?.items.filter((message) => message.id === id)).toHaveLength(1)
    }
    expect(mocks.chatApi.getMessages.mock.calls.slice(beforeReconnectFetches)).toContainEqual([
      room,
      undefined,
      50,
      expect.any(AbortSignal),
    ])
    expect(peekReplayCheckpoint(mocks.user.id, room)).toEqual({
      sequence: 10,
      resumeToken: "resume-after-delivery",
    })
  } finally {
    try {
      await act(async () => {
        resolveRecovery(recoveredPage)
        await recovery
      })
    } finally {
      try {
        session.unmount()
      } finally {
        clearReplayCheckpoints(mocks.user.id)
      }
    }
  }
})

it("bounds rejected replay recovery through the real provider and controller", async () => {
  const { clearReplayCheckpoints, peekReplayCheckpoint, writeReplayCheckpoint } =
    await import("@/hooks/chatReplayCheckpoints")
  const { withExpectedConsole } = await import("@/tests/strictConsole")
  const retryLimitMessage =
    "[ws] Max reconnect attempts reached; giving up. Manual reconnect required."
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  clearReplayCheckpoints(mocks.user.id)
  const session = renderHook(() => useMessengerController(), { wrapper: createWrapper() })
  try {
    // Let the actual query/projection setup settle before controlling transport time.
    // The socket stays CONNECTING, so no heartbeat timer exists yet.
    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
    await waitFor(() =>
      expect(session.result.current.messages.map(({ id }) => id)).toContain(initialMessage.id)
    )
    expect(ControlledWebSocket.instances[0]!.readyState).toBe(ControlledWebSocket.CONNECTING)
    writeReplayCheckpoint(mocks.user.id, chat.id, 12, "composition-rejected-cursor", chat.id)
    const initialFetchCount = mocks.chatApi.getMessages.mock.calls.length
    let lastFetchCount = initialFetchCount
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    })
    await act(async () => ControlledWebSocket.instances[0]!.open())

    await withExpectedConsole(
      "error",
      (args) => {
        if (args[0] !== retryLimitMessage) return false
        expect(args).toStrictEqual([retryLimitMessage, { attempts: 10, lastCode: 4002 }])
        return true
      },
      () =>
        withExpectedConsole(
          "error",
          (args) => {
            if (args[0] !== "[WebSocket] Server error:") return false
            expect(args).toStrictEqual([
              "[WebSocket] Server error:",
              { type: "error", room: chat.id, code: "replay_unavailable" },
            ])
            return true
          },
          async () => {
            for (let reconnects = 0; reconnects <= 10; reconnects += 1) {
              const socket = ControlledWebSocket.instances.at(-1)!
              expect(ControlledWebSocket.instances).toHaveLength(reconnects + 1)
              expect(isTransportConnected).toBe(true)
              expect(framesOfType(socket, "join")).toEqual([
                { type: "join", room: chat.id, resume_token: "composition-rejected-cursor" },
              ])

              await act(() => vi.advanceTimersByTimeAsync(30_000))
              expect(mocks.chatApi.getMessages.mock.calls.slice(lastFetchCount)).toContainEqual([
                chat.id,
                undefined,
                50,
                expect.any(AbortSignal),
              ])
              lastFetchCount = mocks.chatApi.getMessages.mock.calls.length
              const pings = socket.sent
                .map((value) => JSON.parse(value) as { type: string; nonce?: string })
                .filter(({ type }) => type === "heartbeat_ping")
              expect(pings).toHaveLength(1)
              expect(pings[0]!.nonce).toMatch(/^[0-9a-f]{32}$/)
              await act(async () =>
                socket.onmessage?.({
                  data: JSON.stringify({ type: "heartbeat_pong", nonce: pings[0]!.nonce }),
                } as MessageEvent)
              )
              await act(() => vi.advanceTimersByTimeAsync(10_001))
              expect(socket.readyState).toBe(ControlledWebSocket.OPEN)
              expect(isTransportConnected).toBe(true)
              expect(peekReplayCheckpoint(mocks.user.id, chat.id)).toEqual({
                sequence: 12,
                resumeToken: "composition-rejected-cursor",
              })

              await act(async () =>
                socket.onmessage?.({
                  data: JSON.stringify({
                    type: "error",
                    room: chat.id,
                    code: "replay_unavailable",
                  }),
                } as MessageEvent)
              )
              expect(socket.readyState).toBe(ControlledWebSocket.CLOSED)
              expect(isTransportConnected).toBe(false)
              if (reconnects < 10) {
                await act(() => vi.advanceTimersByTimeAsync(60_000))
                expect(ControlledWebSocket.instances).toHaveLength(reconnects + 2)
                await act(async () => ControlledWebSocket.instances.at(-1)!.open())
              }
            }

            await act(() => vi.advanceTimersByTimeAsync(60_000))
            expect(ControlledWebSocket.instances).toHaveLength(11)
            expect(isTransportConnected).toBe(false)
            expect(mocks.ticketPost).toHaveBeenCalledTimes(11)
            expect(mocks.chatApi.getMessages.mock.calls.length).toBeGreaterThanOrEqual(
              initialFetchCount + 11
            )
            expect(peekReplayCheckpoint(mocks.user.id, chat.id)).toEqual({
              sequence: 12,
              resumeToken: "composition-rejected-cursor",
            })
          },
          11
        ),
      1
    )
  } finally {
    try {
      session.unmount()
    } finally {
      vi.useRealTimers()
      clearReplayCheckpoints(mocks.user.id)
    }
  }
})

for (const transition of ["room", "account"] as const) {
  it(`retires old replay debt when the controller changes its ${transition}`, async () => {
    const { clearReplayCheckpoints, peekReplayCheckpoint, writeReplayCheckpoint } =
      await import("@/hooks/chatReplayCheckpoints")
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    vi.mocked(Math.random).mockReturnValue(0.5)
    const originalUser = { ...mocks.user }
    const replacementUserId = "replacement-account"
    const otherRoom = "chat-replacement"
    const nextRoom = transition === "room" ? otherRoom : chat.id
    const nextUserId = transition === "account" ? replacementUserId : originalUser.id
    const otherChat: Chat = { ...chat, id: otherRoom }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [chat, otherChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockImplementation(async (room: string) =>
      room === otherRoom ? otherChat : chat
    )
    mocks.chatApi.getMessages.mockImplementation(
      async (room: string): Promise<MessagesListResponse> => ({
        items: [
          {
            ...initialMessage,
            id: room === chat.id ? initialMessage.id : "message-in-replacement-room",
            chat_id: room,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    )
    clearReplayCheckpoints(originalUser.id)
    clearReplayCheckpoints(replacementUserId)
    const session = renderHook(() => useMessengerController(), { wrapper: createWrapper() })
    try {
      await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
      await waitFor(() =>
        expect(session.result.current.messages.map(({ id }) => id)).toContain(initialMessage.id)
      )
      expect(ControlledWebSocket.instances[0]!.readyState).toBe(ControlledWebSocket.CONNECTING)
      writeReplayCheckpoint(originalUser.id, chat.id, 12, "same-cursor-text", chat.id)
      vi.useFakeTimers({
        toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      const original = ControlledWebSocket.instances[0]!
      await act(async () => original.open())
      expect(framesOfType(original, "join")).toEqual([
        { type: "join", room: chat.id, resume_token: "same-cursor-text" },
      ])
      const rejectJoin = () =>
        original.onmessage?.({
          data: JSON.stringify({ type: "rate_limit_exceeded" }),
        } as MessageEvent)
      await act(async () => rejectJoin())
      await act(() => vi.advanceTimersByTimeAsync(1_050))
      expect(framesOfType(original, "join")).toHaveLength(2)
      await act(async () => rejectJoin())
      expect(original.readyState).toBe(ControlledWebSocket.CLOSED)
      expect(isTransportConnected).toBe(false)

      // This is an intentional logical-scope change, not transport cleanup.
      // Equal sequence/token text prevents value differences from hiding an account leak.
      writeReplayCheckpoint(nextUserId, nextRoom, 12, "same-cursor-text", nextRoom)
      if (transition === "room") mocks.chatId = nextRoom
      else mocks.user.id = nextUserId
      await act(async () => session.rerender())
      await act(() => vi.advanceTimersByTimeAsync(500))
      expect(ControlledWebSocket.instances).toHaveLength(2)
      const replacement = ControlledWebSocket.instances[1]!
      await act(async () => replacement.open())
      expect(isTransportConnected).toBe(true)
      expect(framesOfType(replacement, "join")).toEqual([
        { type: "join", room: nextRoom, resume_token: "same-cursor-text" },
      ])
      if (transition === "account") {
        expect(peekReplayCheckpoint(originalUser.id, chat.id)).toBeUndefined()
      }

      // Spend a retry in the new scope before the healthy pong. Otherwise an
      // already-zero account counter would make the reset assertion vacuous.
      await act(async () => replacement.loseConnection(1006))
      await act(() => vi.advanceTimersByTimeAsync(60_000))
      expect(ControlledWebSocket.instances).toHaveLength(3)
      const healthy = ControlledWebSocket.instances[2]!
      await act(async () => healthy.open())
      expect(framesOfType(healthy, "join")).toEqual([
        { type: "join", room: nextRoom, resume_token: "same-cursor-text" },
      ])
      await act(() => vi.advanceTimersByTimeAsync(30_000))
      const pings = healthy.sent
        .map((value) => JSON.parse(value) as { type: string; nonce?: string })
        .filter(({ type }) => type === "heartbeat_ping")
      expect(pings).toHaveLength(1)
      expect(pings[0]!.nonce).toMatch(/^[0-9a-f]{32}$/)
      await act(async () =>
        healthy.onmessage?.({
          data: JSON.stringify({ type: "heartbeat_pong", nonce: pings[0]!.nonce }),
        } as MessageEvent)
      )
      await act(() => vi.advanceTimersByTimeAsync(10_001))
      expect(healthy.readyState).toBe(ControlledWebSocket.OPEN)
      expect(isTransportConnected).toBe(true)
      await act(async () => healthy.loseConnection(1006))
      await act(() => vi.advanceTimersByTimeAsync(499))
      expect(ControlledWebSocket.instances).toHaveLength(3)
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(ControlledWebSocket.instances).toHaveLength(4)
      expect(peekReplayCheckpoint(nextUserId, nextRoom)).toEqual({
        sequence: 12,
        resumeToken: "same-cursor-text",
      })
    } finally {
      try {
        session.unmount()
      } finally {
        vi.useRealTimers()
        clearReplayCheckpoints(originalUser.id)
        clearReplayCheckpoints(replacementUserId)
        Object.assign(mocks.user, originalUser)
      }
    }
  })
}

it("keeps HTTP message sending available while a legacy hub has not acknowledged a room", async () => {
  const room = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  const previousRoom = chat.id
  chat.id = room
  initialMessage.chat_id = room
  missedMessage.chat_id = room
  mocks.chatId = room
  try {
    const session = renderHook(() => useMessengerController(), { wrapper: createWrapper() })
    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
    const socket = ControlledWebSocket.instances[0]!
    await act(async () => socket.open())
    const join = framesOfType(socket, "join").at(-1) as { payload?: { admission_nonce: string } }
    expect(join.payload?.admission_nonce).toMatch(/^[0-9a-f]{32}$/)
    let delivered: boolean | string = false
    await act(async () => {
      delivered = await session.result.current.handleSendMessage("synthetic", [])
    })
    expect(delivered).toBe(true)
    expect(mocks.chatApi.sendMessage).toHaveBeenCalledWith(
      room,
      "synthetic",
      [],
      undefined,
      expect.any(String)
    )
    session.unmount()
  } finally {
    chat.id = previousRoom
    initialMessage.chat_id = previousRoom
    missedMessage.chat_id = previousRoom
    mocks.chatId = previousRoom
  }
})

const ROOM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

// ws-hub rooms are UUIDs; the join carries an admission nonce only for those.
async function withUuidRoom(run: () => Promise<void>) {
  const previousRoom = chat.id
  chat.id = ROOM
  initialMessage.chat_id = ROOM
  missedMessage.chat_id = ROOM
  mocks.chatId = ROOM
  try {
    await run()
  } finally {
    chat.id = previousRoom
    initialMessage.chat_id = previousRoom
    missedMessage.chat_id = previousRoom
    mocks.chatId = previousRoom
  }
}

const admit = (socket: ControlledWebSocket) => {
  const join = framesOfType(socket, "join").at(-1)
  expect(join?.payload?.admission_nonce).toMatch(/^[0-9a-f]{32}$/)
  return act(async () =>
    socket.onmessage?.({
      data: JSON.stringify({
        type: "room_admitted",
        room: ROOM,
        nonce: join?.payload?.admission_nonce,
      }),
    } as MessageEvent)
  )
}

const roomFetches = () =>
  mocks.chatApi.getMessages.mock.calls.filter(([chatId]) => chatId === ROOM).length

it("publishes confirmed membership through the real MessengerProvider and resyncs the history once", () =>
  withUuidRoom(async () => {
    const session = renderHook(() => useMessengerController(), { wrapper: createWrapper() })
    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
    const socket = ControlledWebSocket.instances[0]!
    await act(async () => socket.open())
    await waitFor(() => expect(session.result.current.messagesLoading).toBe(false))
    const before = roomFetches()
    expect(observedAdmittedRoom).toBeNull()
    await admit(socket)
    await waitFor(() => expect(observedAdmittedRoom).toBe(ROOM))
    await waitFor(() => expect(roomFetches()).toBe(before + 1))
    session.unmount()
  }))

it("shows a message published between the join frame and its commit once the join is confirmed", () =>
  withUuidRoom(async () => {
    // Frame-valid ids, so the late live copy below parses like a real one.
    const peerId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    const read = {
      ...initialMessage,
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      sender_id: peerId,
    }
    const gap = { ...missedMessage, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", sender_id: peerId }
    mocks.chatApi.getMessages.mockImplementation(async (): Promise<MessagesListResponse> => ({
      items: exposeMissedMessage ? [read, gap] : [read],
      has_more: false,
      next_cursor: null,
    }))
    const session = renderHook(() => useMessengerController(), { wrapper: createWrapper() })
    await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
    const socket = ControlledWebSocket.instances[0]!
    await act(async () => socket.open())
    const ids = () => session.result.current.messages.map(({ id }) => id)
    await waitFor(() => expect(ids()).toEqual([read.id]))

    // Published after the history was read and before the join committed: the
    // socket was not in the room yet, so no live frame carries it.
    exposeMissedMessage = true
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(ids()).toEqual([read.id])

    await admit(socket)
    await waitFor(() => expect(ids()).toEqual([read.id, gap.id]))

    // A live copy that arrives later does not add a second row.
    await act(async () =>
      socket.onmessage?.({
        data: JSON.stringify({ type: "new_message", chat_id: ROOM, message: gap }),
      } as MessageEvent)
    )
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(ids()).toEqual([read.id, gap.id])
    session.unmount()
  }))

it.each([1006, 1013])(
  "shows a message published during the rejoin after a %i close once the rejoin is confirmed",
  (closeCode) =>
    withUuidRoom(async () => {
      const session = renderHook(() => useMessengerController(), { wrapper: createWrapper() })
      await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
      const first = ControlledWebSocket.instances[0]!
      await act(async () => first.open())
      await waitFor(() => expect(session.result.current.messagesLoading).toBe(false))
      await admit(first)
      const ids = () => session.result.current.messages.map(({ id }) => id)
      await waitFor(() => expect(ids()).toEqual([initialMessage.id]))

      await act(async () => first.loseConnection(closeCode))
      await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(2))
      const second = ControlledWebSocket.instances[1]!
      await act(async () => second.open())
      await waitFor(() => expect(isTransportConnected).toBe(true))
      // The refresh on reconnect has read the history; the join is still pending.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
      })
      exposeMissedMessage = true
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
      })
      expect(ids()).toEqual([initialMessage.id])

      await admit(second)
      await waitFor(() => expect(ids()).toEqual([initialMessage.id, missedMessage.id]))
      session.unmount()
    })
)
