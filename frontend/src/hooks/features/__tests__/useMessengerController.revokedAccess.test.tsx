import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AxiosError, type AxiosResponse } from "axios"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, Message, MessagesListResponse } from "@/api/chat"
import { announceRoomRevocation } from "@/hooks/roomRevocation"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useMessengerController } from "../useMessengerController"

const mocks = vi.hoisted(() => ({
  chatId: "chat-1" as string | undefined,
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getCurrentChat: vi.fn(),
    getMessages: vi.fn(),
    markRead: vi.fn(),
  },
  navigate: vi.fn(),
  messenger: {
    presenceMap: {},
    isConnected: true,
    sendJoin: vi.fn(),
    sendLeave: vi.fn(),
  },
  user: { id: "current-user", full_name: "Current User", role: "student" } as {
    id: string
    full_name: string
    role: string
  } | null,
}))

vi.mock("@/api/chat", () => ({ chatApi: mocks.chatApi }))
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ chatId: mocks.chatId }),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: mocks.user }) }))
vi.mock("@/contexts/MessengerContext", () => ({ useMessenger: () => mocks.messenger }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/api/client", () => ({ default: { get: vi.fn() } }))

const cachedChat = {
  id: "chat-1",
  chat_type: "group",
  name: "Removed from this group",
  created_by: "owner",
  participants: [
    { id: "current-user", full_name: "Current User" },
    { id: "owner", full_name: "Owner" },
  ],
} as unknown as Chat
const cachedMessage: Message = {
  id: "secret-1",
  chat_id: "chat-1",
  sender_id: "owner",
  content: "history the removed member saw earlier",
  created_at: "2026-11-09T10:00:00Z",
  read_status: true,
  attachments: [],
}
const cachedPage: MessagesListResponse = {
  items: [cachedMessage],
  has_more: false,
  next_cursor: null,
}

function httpError(status: number): AxiosError {
  return new AxiosError("request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
  } as AxiosResponse)
}

let queryClient: QueryClient

// Restore the cache a reload brings back from IndexedDB, then answer as the server does.
function renderRestored(status: number, ageMs = 60 * 60_000) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  // Restored data carries its original age, so it is stale and the hook refetches it.
  const restoredAt = Date.now() - ageMs
  queryClient.setQueryData(["chats", "chat-1"], cachedChat, { updatedAt: restoredAt })
  queryClient.setQueryData(["messages", "chat-1"], cachedPage, { updatedAt: restoredAt })
  mocks.chatApi.getChat.mockRejectedValue(httpError(status))
  mocks.chatApi.getMessages.mockRejectedValue(httpError(status))
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return renderHook(() => useMessengerController(), { wrapper: Wrapper })
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.chatId = "chat-1"
  mocks.user = { id: "current-user", full_name: "Current User", role: "student" }
  mocks.chatApi.getChats.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  mocks.chatApi.getCurrentChat.mockResolvedValue(cachedChat)
  mocks.chatApi.markRead.mockResolvedValue({ success: true })
})

afterEach(() => {
  queryClient.clear()
})

describe("a chat the server no longer shows to this user", () => {
  it.each([403, 404])("drops the restored chat and history on %i", async (status) => {
    const { result, unmount } = renderRestored(status)

    await waitFor(() => expect(queryClient.getQueryData(["chats", "chat-1"])).toBeNull())
    await waitFor(() => expect(result.current.messages).toEqual([]))
    expect(result.current.activeChat).toBeNull()
    expect(mocks.chatApi.getChat).toHaveBeenCalled()
    expect(mocks.chatApi.getMessages).toHaveBeenCalled()
    expect(queryClient.getQueryData(["chats", "chat-1"])).toBeNull()
    expect(queryClient.getQueryData(["messages", "chat-1"])).toEqual({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    expect(result.current.messagesError).toBe(false)
    unmount()
  })

  it("drops a restored chat that is still fresh when the server list lacks it", async () => {
    // A reload seconds after removal restores data younger than the stale time.
    const { result, unmount } = renderRestored(403, 0)

    await waitFor(() => expect(queryClient.getQueryData(["chats", "chat-1"])).toBeNull())
    await waitFor(() => expect(result.current.messages).toEqual([]))
    expect(result.current.activeChat).toBeNull()
    expect(mocks.chatApi.getChat).toHaveBeenCalled()
    unmount()
  })

  it("keeps the cached chat for offline reading when the server fails", async () => {
    const { result, unmount } = renderRestored(503)

    await waitFor(() => expect(result.current.messagesError).toBe(true))
    expect(result.current.activeChat?.id).toBe("chat-1")
    expect(result.current.messages.map(({ id }) => id)).toEqual(["secret-1"])
    expect(queryClient.getQueryData(["messages", "chat-1"])).toEqual(cachedPage)
    unmount()
  })
})

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function renderOpenChat() {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  queryClient.setQueryData(["chats", "chat-1"], cachedChat)
  queryClient.setQueryData(["messages", "chat-1"], cachedPage)
  mocks.chatApi.getChats.mockResolvedValue({
    items: [cachedChat],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockResolvedValue(cachedChat)
  mocks.chatApi.getMessages.mockResolvedValue(cachedPage)
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const hook = renderHook(() => useMessengerController(), { wrapper: Wrapper })
  await waitFor(() => expect(hook.result.current.activeChat?.id).toBe("chat-1"))
  return hook
}

describe("room revocation handling", () => {
  it("checks room revocation with getCurrentChat using abort signal and background options", async () => {
    const checkDeferred = createDeferred<Chat>()
    const { unmount } = await renderOpenChat()
    mocks.chatApi.getCurrentChat.mockReturnValue(checkDeferred.promise)

    act(() => announceRoomRevocation("chat-1"))

    expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledExactlyOnceWith("chat-1", {
      signal: expect.any(AbortSignal),
      backgroundRequest: true,
      backgroundRetry: "never",
    })
    await act(async () => {
      checkDeferred.resolve(cachedChat)
    })
    unmount()
  })

  it.each(["unmount", "chat switch", "account switch"] as const)(
    "aborts the in-flight room revocation check on %s",
    async (trigger) => {
      const checkDeferred = createDeferred<Chat>()
      const { rerender, unmount } = await renderOpenChat()
      mocks.chatApi.getCurrentChat.mockReturnValue(checkDeferred.promise)

      act(() => announceRoomRevocation("chat-1"))
      expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledTimes(1)
      const options = mocks.chatApi.getCurrentChat.mock.calls[0]?.[1] as { signal: AbortSignal }
      expect(options.signal.aborted).toBe(false)

      if (trigger === "unmount") {
        unmount()
      } else if (trigger === "chat switch") {
        mocks.chatId = "chat-2"
        rerender()
      } else {
        mocks.user = { id: "other-user", full_name: "Current User", role: "student" }
        rerender()
      }

      expect(options.signal.aborted).toBe(true)
      await act(async () => {
        checkDeferred.reject(httpError(404))
      })
      expect(mocks.navigate).not.toHaveBeenCalled()
      if (trigger !== "unmount") unmount()
    }
  )

  it("does not navigate on a revoked 404 after the session epoch changes", async () => {
    const checkDeferred = createDeferred<Chat>()
    const { unmount } = await renderOpenChat()
    mocks.chatApi.getCurrentChat.mockReturnValue(checkDeferred.promise)

    act(() => announceRoomRevocation("chat-1"))
    expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledTimes(1)

    act(() => invalidateSessionEpoch())
    await act(async () => {
      checkDeferred.reject(httpError(404))
    })

    expect(mocks.navigate).not.toHaveBeenCalled()
    unmount()
  })

  it("does not remove queries when the session epoch changes while leaving a revoked chat", async () => {
    const checkDeferred = createDeferred<Chat>()
    const navDeferred = createDeferred<void>()
    const { unmount } = await renderOpenChat()
    const removeQueries = vi.spyOn(queryClient, "removeQueries")
    mocks.chatApi.getCurrentChat.mockReturnValue(checkDeferred.promise)
    mocks.navigate.mockReturnValue(navDeferred.promise)

    act(() => announceRoomRevocation("chat-1"))
    expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledTimes(1)

    await act(async () => {
      checkDeferred.reject(httpError(404))
    })
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", ignoreBlocker: true })
    )

    act(() => invalidateSessionEpoch())
    await act(async () => {
      navDeferred.resolve()
    })

    expect(removeQueries).not.toHaveBeenCalledWith({ queryKey: ["messages", "chat-1"] })
    expect(removeQueries).not.toHaveBeenCalledWith({ queryKey: ["chats", "chat-1"] })
    unmount()
  })

  it("removes queries on a normal revoked 404 close even after navigation changes selectedChatId", async () => {
    const checkDeferred = createDeferred<Chat>()
    const navDeferred = createDeferred<void>()
    const { rerender, unmount } = await renderOpenChat()
    const removeQueries = vi.spyOn(queryClient, "removeQueries")
    mocks.chatApi.getCurrentChat.mockReturnValue(checkDeferred.promise)
    mocks.navigate.mockReturnValue(navDeferred.promise)

    act(() => announceRoomRevocation("chat-1"))
    expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledTimes(1)

    await act(async () => {
      checkDeferred.reject(httpError(404))
    })
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", ignoreBlocker: true })
    )

    mocks.chatId = undefined
    rerender()

    await act(async () => {
      navDeferred.resolve()
    })

    await waitFor(() =>
      expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["messages", "chat-1"] })
    )
    expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["chats", "chat-1"] })
    unmount()
  })

  it("ignores room revocation events when there is no authenticated user", () => {
    mocks.user = null
    mocks.chatId = "chat-1"
    mocks.chatApi.getChat.mockResolvedValue(cachedChat)
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { unmount } = renderHook(() => useMessengerController(), { wrapper: Wrapper })

    act(() => announceRoomRevocation("chat-1"))

    expect(mocks.chatApi.getCurrentChat).not.toHaveBeenCalled()
    unmount()
  })
})
