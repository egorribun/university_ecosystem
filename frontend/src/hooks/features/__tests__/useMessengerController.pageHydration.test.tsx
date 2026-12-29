// Behavioral tests for useMessengerController message page hydration across disjoint, empty, and overlapping refetches.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message as ApiMessage, MessagesListResponse } from "@/api/chat"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import {
  createControllerHarness,
  makeControllerChat,
  makeControllerMessage,
  restoreCurrentBrowserSession,
} from "./messengerControllerTestHelpers"

const mocks = vi.hoisted(() => ({
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getMessages: vi.fn(),
    sendMessage: vi.fn(),
    markRead: vi.fn(),
    createChat: vi.fn(),
    createGroup: vi.fn(),
    renameChat: vi.fn(),
    addParticipant: vi.fn(),
    removeParticipant: vi.fn(),
    forwardMessages: vi.fn(),
    clearChat: vi.fn(),
    deleteChat: vi.fn(),
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
  },
  navigate: vi.fn(),
  paramsRef: { current: { chatId: "chat-1" } as { chatId?: string } },
  authUserRef: {
    current: {
      id: "user-1",
      email: "user1@example.com",
      full_name: "User One",
      avatar_url: "/avatar.png",
      is_active: true,
      role: "student",
    } as {
      id: string
      email: string
      full_name: string
      avatar_url: string
      is_active: boolean
      role: string
    } | null,
  },
  sendJoin: vi.fn(),
  sendLeave: vi.fn(),
  apiClient: { get: vi.fn() },
}))

vi.mock("@/api/chat", () => ({
  chatApi: mocks.chatApi,
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => mocks.paramsRef.current,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.authUserRef.current }),
}))

vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    presenceMap: {},
    isConnected: true,
    sendTyping: vi.fn(),
    sendJoin: mocks.sendJoin,
    sendLeave: mocks.sendLeave,
    getTypingUsersForChat: () => [],
    unreadCount: 0,
  }),
}))

vi.mock("@/api/client", () => ({
  default: mocks.apiClient,
}))

import { useMessengerController } from "../useMessengerController"

const messageKey = ["messages", "chat-1"] as const
const baseTimeMs = Date.parse("2026-08-25T10:00:00Z")

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })

const makeSequentialMessage = (index: number, overrides: Partial<ApiMessage> = {}): ApiMessage =>
  makeControllerMessage(`m-${index}`, {
    created_at: new Date(baseTimeMs + index * 60_000).toISOString(),
    ...overrides,
  })

const makeRange = (start: number, end: number): ApiMessage[] =>
  Array.from({ length: end - start + 1 }, (_, offset) => makeSequentialMessage(start + offset))

const activeClients = new Set<QueryClient>()

const withRefetchedPage = async (
  current: MessagesListResponse,
  fetched: MessagesListResponse,
  check: (state: ReturnType<typeof useMessengerController>, cache: MessagesListResponse) => void,
  options?: {
    whilePending?: (queryClient: QueryClient) => void
    afterSettled?: (
      getState: () => ReturnType<typeof useMessengerController>,
      queryClient: QueryClient
    ) => Promise<void>
  }
) => {
  const pendingPage = createDeferred<MessagesListResponse>()
  mocks.chatApi.getMessages.mockReturnValueOnce(pendingPage.promise)
  const queryClient = createQueryClient()
  activeClients.add(queryClient)
  queryClient.setQueryData(messageKey, current)
  const { HookWrapper } = createControllerHarness(queryClient, { withEnglishI18n: true })
  const { result, unmount } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
  let request: Promise<unknown> | undefined
  try {
    await waitFor(
      () => {
        expect(result.current.messages.map(({ id }) => id)).toEqual(
          current.items.map(({ id }) => id)
        )
      },
      { timeout: 1000 }
    )
    act(() => {
      request = result.current.refetchMessages()
    })
    await waitFor(
      () => {
        expect(queryClient.getQueryState(messageKey)?.fetchStatus).toBe("fetching")
        expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(1)
      },
      { timeout: 1000 }
    )
    act(() => {
      options?.whilePending?.(queryClient)
    })
    await act(async () => {
      pendingPage.resolve(fetched)
      await request
    })
    await waitFor(
      () => {
        const cache = queryClient.getQueryData<MessagesListResponse>(messageKey)
        expect(cache).toBeDefined()
        if (cache) check(result.current, cache)
      },
      { timeout: 1000 }
    )
    if (options?.afterSettled) {
      await options.afterSettled(() => result.current, queryClient)
    }
  } finally {
    try {
      unmount()
    } finally {
      pendingPage.resolve(fetched)
      try {
        await request
      } finally {
        try {
          await queryClient.cancelQueries()
        } finally {
          queryClient.clear()
          activeClients.delete(queryClient)
        }
      }
    }
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  window.localStorage.clear()
  acceptBrowserSessionGeneration()
  await Promise.resolve()
  mocks.paramsRef.current = { chatId: "chat-1" }
  mocks.authUserRef.current = {
    id: "user-1",
    email: "user1@example.com",
    full_name: "User One",
    avatar_url: "/avatar.png",
    is_active: true,
    role: "student",
  }
  mocks.chatApi.getChats.mockResolvedValue({
    items: [makeControllerChat("chat-1")],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockResolvedValue(makeControllerChat("chat-1"))
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  for (const client of activeClients) {
    await client.cancelQueries()
    client.clear()
  }
  activeClients.clear()
  restoreCurrentBrowserSession()
  await Promise.resolve()
})

describe("useMessengerController page hydration", () => {
  it("replaces stale cached history with a disjoint server page and pages older from the new cursor", async () => {
    const cached = makeRange(1, 50)
    const server = makeRange(52, 101)
    const serverIds = server.map(({ id }) => id)

    await withRefetchedPage(
      { items: cached, has_more: true, next_cursor: "cursor-old" },
      { items: server, has_more: true, next_cursor: "cursor-52" },
      (state, cache) => {
        expect(cache.items.map(({ id }) => id)).toEqual(serverIds)
        expect(cache.has_more).toBe(true)
        expect(cache.next_cursor).toBe("cursor-52")
        expect(state.messages.map(({ id }) => id)).toEqual(serverIds)
        expect(state.hasMoreMessages).toBe(true)
      },
      {
        afterSettled: async (getState) => {
          mocks.chatApi.getMessages.mockResolvedValueOnce({
            items: [makeSequentialMessage(51)],
            has_more: true,
            next_cursor: "cursor-51",
          })
          await act(async () => {
            await getState().handleLoadOlderMessages()
          })
          expect(mocks.chatApi.getMessages).toHaveBeenCalledWith(
            "chat-1",
            "cursor-52",
            50,
            expect.anything()
          )
        },
      }
    )
  })

  it("drops stale history when a message from the disjoint server page arrives live during refetch", async () => {
    const cached = makeRange(1, 50)
    const server = makeRange(52, 101)
    const serverIds = server.map(({ id }) => id)
    const liveCopyOfNewest = makeSequentialMessage(101)

    await withRefetchedPage(
      { items: cached, has_more: true, next_cursor: "cursor-old" },
      { items: server, has_more: true, next_cursor: "cursor-52" },
      (state, cache) => {
        expect(cache.items.map(({ id }) => id)).toEqual(serverIds)
        expect(cache.has_more).toBe(true)
        expect(cache.next_cursor).toBe("cursor-52")
        expect(state.messages.map(({ id }) => id)).toEqual(serverIds)
      },
      {
        whilePending: (queryClient) => {
          queryClient.setQueryData<MessagesListResponse>(messageKey, {
            items: [...cached, liveCopyOfNewest],
            has_more: true,
            next_cursor: "cursor-old",
          })
        },
      }
    )
  })

  it("keeps only newer post-request arrivals on a disjoint refetch and drops older or invalid-timestamp insertions", async () => {
    const cached = makeRange(1, 50)
    const server = makeRange(52, 101)
    const olderArrival = makeSequentialMessage(0)
    const invalidTimestampArrival = makeControllerMessage("m-bad", {
      created_at: "not-a-date",
    })
    const newerArrival = makeSequentialMessage(102)
    const expectedIds = [...server.map(({ id }) => id), "m-102"]

    await withRefetchedPage(
      { items: cached, has_more: true, next_cursor: "cursor-old" },
      { items: server, has_more: true, next_cursor: "cursor-52" },
      (state, cache) => {
        const cacheIds = cache.items.map(({ id }) => id)
        expect(cacheIds).toEqual(expectedIds)
        expect(cacheIds).not.toContain("m-0")
        expect(cacheIds).not.toContain("m-bad")
        expect(cache.has_more).toBe(true)
        expect(cache.next_cursor).toBe("cursor-52")
        expect(state.messages.map(({ id }) => id)).toEqual(expectedIds)
      },
      {
        whilePending: (queryClient) => {
          queryClient.setQueryData<MessagesListResponse>(messageKey, {
            items: [...cached, olderArrival, invalidTimestampArrival, newerArrival],
            has_more: true,
            next_cursor: "cursor-old",
          })
        },
      }
    )
  })

  it("clears cached history when an authoritative refetch returns an empty page", async () => {
    const cached = makeRange(1, 100)

    await withRefetchedPage(
      { items: cached, has_more: true, next_cursor: "cursor-old" },
      { items: [], has_more: false, next_cursor: null },
      (state, cache) => {
        expect(cache).toEqual({
          items: [],
          has_more: false,
          next_cursor: null,
        })
        expect(state.messages).toEqual([])
        expect(state.hasMoreMessages).toBe(false)
      }
    )
  })

  it("keeps only a post-request message when the server returns an empty cleared page", async () => {
    const cached = makeRange(1, 100)
    const arrivedAfterStart = makeControllerMessage("m-after", {
      created_at: new Date(baseTimeMs + 101 * 60_000).toISOString(),
    })

    await withRefetchedPage(
      { items: cached, has_more: true, next_cursor: "cursor-old" },
      { items: [], has_more: false, next_cursor: null },
      (state, cache) => {
        expect(cache).toEqual({
          items: [arrivedAfterStart],
          has_more: false,
          next_cursor: null,
        })
        expect(state.messages.map(({ id }) => id)).toEqual(["m-after"])
        expect(state.hasMoreMessages).toBe(false)
      },
      {
        whilePending: (queryClient) => {
          queryClient.setQueryData<MessagesListResponse>(messageKey, {
            items: [...cached, arrivedAfterStart],
            has_more: true,
            next_cursor: "cursor-old",
          })
        },
      }
    )
  })

  it.each([
    {
      name: "keeps remaining older pagination cursor when overlapping pages are hydrated",
      currentHasMore: true,
      currentNextCursor: "cursor-older",
    },
    {
      name: "keeps exhausted older pagination when overlapping pages are hydrated",
      currentHasMore: false,
      currentNextCursor: null,
    },
  ])("$name", async ({ currentHasMore, currentNextCursor }) => {
    const cached = makeRange(1, 60)
    const server = makeRange(50, 65)
    const expectedIds = makeRange(1, 65).map(({ id }) => id)

    await withRefetchedPage(
      { items: cached, has_more: currentHasMore, next_cursor: currentNextCursor },
      { items: server, has_more: true, next_cursor: "cursor-page-1" },
      (state, cache) => {
        expect(cache.items.map(({ id }) => id)).toEqual(expectedIds)
        expect(cache.has_more).toBe(currentHasMore)
        expect(cache.next_cursor).toBe(currentNextCursor)
        expect(state.messages.map(({ id }) => id)).toEqual(expectedIds)
        expect(state.hasMoreMessages).toBe(currentHasMore)
      }
    )
  })

  it("drops cleared history when a single live message overlaps a has_more=false refetch", async () => {
    const live = makeSequentialMessage(51)

    await withRefetchedPage(
      { items: [...makeRange(1, 50), live], has_more: true, next_cursor: "cursor-old" },
      { items: [live], has_more: false, next_cursor: null },
      (state, cache) => {
        expect(cache.items.map(({ id }) => id)).toEqual(["m-51"])
        expect(cache.has_more).toBe(false)
        expect(cache.next_cursor).toBeNull()
        expect(state.messages.map(({ id }) => id)).toEqual(["m-51"])
        expect(state.hasMoreMessages).toBe(false)
      }
    )
  })

  it("replaces stale history and cursor when only a newest live message overlaps a disjoint has_more=true refetch", async () => {
    const cached = [...makeRange(1, 50), makeSequentialMessage(101)]
    const server = makeRange(52, 101)
    const serverIds = server.map(({ id }) => id)

    await withRefetchedPage(
      { items: cached, has_more: true, next_cursor: "cursor-old" },
      { items: server, has_more: true, next_cursor: "cursor-52" },
      (state, cache) => {
        expect(cache.items.map(({ id }) => id)).toEqual(serverIds)
        expect(cache.has_more).toBe(true)
        expect(cache.next_cursor).toBe("cursor-52")
        expect(state.messages.map(({ id }) => id)).toEqual(serverIds)
        expect(state.hasMoreMessages).toBe(true)
      }
    )
  })
})
