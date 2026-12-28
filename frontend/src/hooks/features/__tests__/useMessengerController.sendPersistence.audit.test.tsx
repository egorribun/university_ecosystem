import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClientProvider, dehydrate, type QueryClient } from "@tanstack/react-query"
import {
  persistQueryClientRestore,
  persistQueryClientSave,
  type PersistedClient,
} from "@tanstack/react-query-persist-client"
import { clear, get, set } from "idb-keyval"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, Message, MessagesListResponse } from "@/api/chat"
import {
  createQueryClient,
  getQueryCacheIdentity,
  persistOptions,
  setQueryCacheIdentity,
} from "@/app/queryClient"
import { clearReplayCheckpoints } from "@/hooks/chatReplayCheckpoints"
import { SEND_MESSAGE_MUTATION_KEY } from "@/hooks/sendMessageMutationKey"
import { useChatWebSocket, WebSocketProvider } from "@/hooks/useChatWebSocket"
import { acceptBrowserSessionGeneration, rotateBrowserSession } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"

const OWNER_ID = "550e8400-e29b-41d4-a716-446655440010"
const CHAT_ID = "550e8400-e29b-41d4-a716-446655440020"
const SELF_MSG_ID = "550e8400-e29b-41d4-a716-446655440030"
const LEGACY_MSG_ID = "550e8400-e29b-41d4-a716-446655440031"
const WIPE_WITNESS_KEY = `schedule:notes:v2:${JSON.stringify(["wipe-witness", "lesson"])}`

const snapshotKey = (owner: string) => `reactQuery:v2:${encodeURIComponent(owner)}`

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  navigate: vi.fn(),
  sendJoin: vi.fn(),
  sendLeave: vi.fn(),
  dbUpsert: vi.fn(),
  purgeOfflineDatabase: vi.fn(),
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
}))

vi.mock("@/api/chat", () => ({ chatApi: mocks.chatApi }))
vi.mock("@/api/client", () => ({
  default: {
    post: mocks.apiPost,
    get: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  getBackgroundRetryDelay: vi.fn(() => 1000),
  resetEtagCache: vi.fn(),
  registerSigningKeyAccessor: vi.fn(),
}))
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ chatId: CHAT_ID }),
}))
vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    presenceMap: {},
    isConnected: true,
    sendJoin: mocks.sendJoin,
    sendLeave: mocks.sendLeave,
  }),
}))
vi.mock("@/db/lazy", () => ({
  getDatabaseLazily: () =>
    Promise.resolve({
      messages: { upsert: mocks.dbUpsert },
    }),
}))
vi.mock("@/db/purge", () => ({
  purgeOfflineDatabase: mocks.purgeOfflineDatabase,
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))

import { useMessengerController } from "../useMessengerController"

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
    if (this.readyState !== ControlledWebSocket.OPEN) {
      throw new Error("socket is not open")
    }
    this.sent.push(data)
  }

  open() {
    this.readyState = ControlledWebSocket.OPEN
    this.onopen?.(new Event("open"))
  }

  receive(frame: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }))
  }

  close() {
    this.readyState = ControlledWebSocket.CLOSED
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function activeChat(): Chat {
  return {
    id: CHAT_ID,
    chat_type: "dm",
    participants: [],
    unread_count: 0,
    created_at: "2026-10-22T12:00:00.000Z",
    updated_at: "2026-10-22T12:00:00.000Z",
  }
}

function confirmedMessage(id: string, content: string, createdAt: string): Message {
  return {
    id,
    chat_id: CHAT_ID,
    sender_id: OWNER_ID,
    content,
    created_at: createdAt,
    read_status: false,
    attachments: [],
  }
}

function pendingMutationState(variables: Record<string, unknown>, isPaused: boolean) {
  return {
    context: undefined,
    data: undefined,
    error: null,
    failureCount: 0,
    failureReason: null,
    isPaused,
    status: "pending" as const,
    variables,
    submittedAt: 1,
  }
}

function selfAuthoredFrame(id: string, createdAt: string) {
  return {
    type: "new_message",
    chat_id: CHAT_ID,
    message: {
      id,
      chat_id: CHAT_ID,
      sender_id: OWNER_ID,
      content: "",
      created_at: createdAt,
      read_status: false,
      attachments: [],
      sender: null,
    },
  }
}

async function signOutAndSettle() {
  const wipeQueued = getQueryCacheIdentity() !== null || useAuthStore.getState().loading
  if (wipeQueued) {
    await set(WIPE_WITNESS_KEY, { text: "witness", updatedAt: 1 })
  }
  useAuthStore.setState({ user: null, loading: false, pendingMfa: null })
  if (wipeQueued) {
    await waitFor(async () => expect(await get(WIPE_WITNESS_KEY)).toBeUndefined())
  }
}

async function setupSession() {
  await clear()
  rotateBrowserSession()
  acceptBrowserSessionGeneration()
  useAuthStore.setState({
    user: { ...testUser, id: OWNER_ID },
    loading: false,
    pendingMfa: null,
  })
  setQueryCacheIdentity(OWNER_ID)
}

function mountChatSocket(client: QueryClient) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <WebSocketProvider>{children}</WebSocketProvider>
    </QueryClientProvider>
  )
  return renderHook(() => useChatWebSocket({ enabled: true, currentUserId: OWNER_ID }), {
    wrapper,
  })
}

async function deliverSelfEmptyMessage(id: string, createdAt: string) {
  await waitFor(() => expect(ControlledWebSocket.instances).toHaveLength(1))
  const socket = ControlledWebSocket.instances[0]
  if (!socket) throw new Error("Expected WebSocket instance")
  act(() => {
    socket.open()
    socket.receive(selfAuthoredFrame(id, createdAt))
  })
}

beforeEach(async () => {
  vi.resetAllMocks()
  ControlledWebSocket.instances = []
  vi.stubGlobal("WebSocket", ControlledWebSocket)
  mocks.apiPost.mockResolvedValue({ data: { ticket: "ws-ticket", expires_in: 15 } })
  mocks.dbUpsert.mockResolvedValue(undefined)
  mocks.purgeOfflineDatabase.mockResolvedValue(undefined)
  mocks.chatApi.getChats.mockResolvedValue({
    items: [activeChat()],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockResolvedValue(activeChat())
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.markRead.mockResolvedValue({ success: true })
  mocks.chatApi.sendTyping.mockResolvedValue(undefined)
  rotateBrowserSession()
  acceptBrowserSessionGeneration()
  await signOutAndSettle()
  await clear()
  clearReplayCheckpoints(OWNER_ID)
})

afterEach(async () => {
  cleanup()
  await signOutAndSettle()
  await clear()
  clearReplayCheckpoints(OWNER_ID)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("send mutation persistence and snapshot healing", () => {
  it("does not persist an in-flight send mutation and shows own empty-content messages after restore", async () => {
    await setupSession()
    const sourceClient = createQueryClient()
    const restoredClient = createQueryClient()
    const pendingSend = deferred<Message>()
    mocks.chatApi.sendMessage.mockReturnValue(pendingSend.promise)

    sourceClient.setQueryData(["schedule"], ["kept-schedule"])
    sourceClient
      .getMutationCache()
      .build(
        sourceClient,
        { mutationKey: ["schedule", "create"] },
        pendingMutationState({ title: "offline item" }, true)
      )

    const controllerWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={sourceClient}>{children}</QueryClientProvider>
    )
    const controllerHook = renderHook(() => useMessengerController(), {
      wrapper: controllerWrapper,
    })
    let wsHook: ReturnType<typeof mountChatSocket> | undefined
    let delivery: Promise<boolean | string> | undefined

    try {
      act(() => {
        delivery = controllerHook.result.current.handleSendMessage("", [])
      })
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledOnce())
      expect(
        sourceClient
          .getMutationCache()
          .findAll({ mutationKey: SEND_MESSAGE_MUTATION_KEY, status: "pending" })
      ).toHaveLength(1)

      await persistQueryClientSave({ ...persistOptions, queryClient: sourceClient })
      const saved = await get<PersistedClient>(snapshotKey(OWNER_ID))
      expect(saved).toBeDefined()
      expect(saved?.clientState.queries.map((query) => query.queryKey)).toContainEqual(["schedule"])
      expect(saved?.clientState.mutations.map((mutation) => mutation.mutationKey)).toStrictEqual([
        ["schedule", "create"],
      ])
      expect(
        dehydrate(sourceClient, persistOptions.dehydrateOptions).mutations.map(
          (mutation) => mutation.mutationKey
        )
      ).toStrictEqual([["schedule", "create"]])

      await persistQueryClientRestore({ ...persistOptions, queryClient: restoredClient })
      expect(
        restoredClient.getMutationCache().findAll({ mutationKey: SEND_MESSAGE_MUTATION_KEY })
      ).toHaveLength(0)
      const restoredScheduleMutations = restoredClient
        .getMutationCache()
        .findAll({ mutationKey: ["schedule", "create"], status: "pending" })
      expect(restoredScheduleMutations).toHaveLength(1)
      expect(restoredScheduleMutations[0]?.state.isPaused).toBe(true)
      expect(restoredClient.getQueryData(["schedule"])).toStrictEqual(["kept-schedule"])

      wsHook = mountChatSocket(restoredClient)
      await deliverSelfEmptyMessage(SELF_MSG_ID, "2026-10-22T12:05:00.000Z")

      const restoredMessages = restoredClient.getQueryData<MessagesListResponse>([
        "messages",
        CHAT_ID,
      ])
      expect(
        restoredMessages?.items.map((message) => ({ id: message.id, content: message.content }))
      ).toStrictEqual([{ id: SELF_MSG_ID, content: "" }])
    } finally {
      wsHook?.unmount()
      await act(async () => {
        pendingSend.resolve(confirmedMessage(SELF_MSG_ID, "", "2026-10-22T12:05:00.000Z"))
        await Promise.allSettled(delivery ? [delivery] : [])
      })
      controllerHook.unmount()
      await signOutAndSettle()
      sourceClient.clear()
      restoredClient.clear()
    }
  })

  it("heals a legacy persisted pending send on restore while keeping queries and other mutations", async () => {
    await setupSession()
    const legacyClient = createQueryClient()
    const restoredClient = createQueryClient()

    legacyClient.setQueryData(["schedule"], ["legacy-schedule"])
    legacyClient
      .getMutationCache()
      .build(
        legacyClient,
        { mutationKey: [...SEND_MESSAGE_MUTATION_KEY] },
        pendingMutationState({ chatId: CHAT_ID, content: "" }, false)
      )
    legacyClient
      .getMutationCache()
      .build(
        legacyClient,
        { mutationKey: ["private", "action"], meta: { persist: false } },
        pendingMutationState({ value: "private" }, true)
      )
    legacyClient
      .getMutationCache()
      .build(
        legacyClient,
        { meta: { persist: true } },
        pendingMutationState({ value: "keyless" }, true)
      )
    legacyClient
      .getMutationCache()
      .build(
        legacyClient,
        { mutationKey: ["ordinary"] },
        pendingMutationState({ value: "ordinary" }, true)
      )
    legacyClient
      .getMutationCache()
      .build(
        legacyClient,
        { mutationKey: ["messages", "other"] },
        pendingMutationState({ value: "other-message-action" }, true)
      )
    legacyClient
      .getMutationCache()
      .build(
        legacyClient,
        { mutationKey: ["schedule", "create"] },
        pendingMutationState({ title: "offline item" }, true)
      )

    const legacySnapshot: PersistedClient = {
      timestamp: Date.now(),
      buster: persistOptions.buster ?? "",
      clientState: dehydrate(legacyClient, {
        shouldDehydrateQuery: () => true,
        shouldDehydrateMutation: () => true,
      }),
    }
    expect(legacySnapshot.clientState.mutations).toHaveLength(6)
    await set(snapshotKey(OWNER_ID), legacySnapshot)

    let wsHook: ReturnType<typeof mountChatSocket> | undefined
    try {
      await persistQueryClientRestore({ ...persistOptions, queryClient: restoredClient })
      expect(
        restoredClient
          .getMutationCache()
          .findAll({ mutationKey: SEND_MESSAGE_MUTATION_KEY, exact: true })
      ).toHaveLength(0)
      expect(
        restoredClient
          .getMutationCache()
          .findAll({ mutationKey: ["private", "action"], exact: true })
      ).toHaveLength(0)
      expect(
        restoredClient.getMutationCache().findAll({ mutationKey: ["ordinary"], exact: true })
      ).toHaveLength(1)
      expect(
        restoredClient
          .getMutationCache()
          .findAll({ mutationKey: ["messages", "other"], exact: true })
      ).toHaveLength(1)
      expect(
        restoredClient
          .getMutationCache()
          .findAll({ mutationKey: ["schedule", "create"], exact: true })
      ).toHaveLength(1)
      expect(restoredClient.getMutationCache().getAll()).toHaveLength(4)
      expect(
        restoredClient
          .getMutationCache()
          .getAll()
          .some(
            (mutation) =>
              mutation.options.mutationKey === undefined && mutation.options.meta?.persist === true
          )
      ).toBe(true)
      expect(restoredClient.getQueryData(["schedule"])).toStrictEqual(["legacy-schedule"])

      wsHook = mountChatSocket(restoredClient)
      await deliverSelfEmptyMessage(LEGACY_MSG_ID, "2026-10-22T12:06:00.000Z")

      const restoredMessages = restoredClient.getQueryData<MessagesListResponse>([
        "messages",
        CHAT_ID,
      ])
      expect(
        restoredMessages?.items.map((message) => ({ id: message.id, content: message.content }))
      ).toStrictEqual([{ id: LEGACY_MSG_ID, content: "" }])
    } finally {
      wsHook?.unmount()
      await signOutAndSettle()
      legacyClient.clear()
      restoredClient.clear()
    }
  })
})
