import { act, cleanup, render, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, ChatsListResponse, PresenceStatus } from "@/api/chat"
import type { ChatParticipant } from "@/api/generated"
import { deferred } from "@/tests/helpers/testHarness"

type PresenceCallback = (userId: string, active: boolean, lastSeen: string | null) => void

const mocks = vi.hoisted(() => ({
  useChatWebSocket: vi.fn(),
  useAuth: vi.fn(),
  getChats:
    vi.fn<(cursor?: string, limit?: number, signal?: AbortSignal) => Promise<ChatsListResponse>>(),
  endExpiredSession: vi.fn(),
  onPresenceUpdate: null as PresenceCallback | null,
}))

vi.mock("@/hooks/useChatWebSocket", () => ({
  useChatWebSocket: (options: { onPresenceUpdate?: PresenceCallback }) => {
    mocks.onPresenceUpdate = options.onPresenceUpdate ?? null
    return mocks.useChatWebSocket(options)
  },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: mocks.useAuth,
}))

vi.mock("@/api/chat", () => ({
  chatApi: {
    getChats: mocks.getChats,
  },
}))

import { chatsQueryOptions } from "@/api/hooks/messenger"
import { MessengerProvider, useMessenger } from "@/contexts/MessengerContext"

function makeParticipant(id: string): ChatParticipant {
  return {
    id,
    email: "",
    full_name: id,
    avatar_url: null,
    is_active: true,
  }
}

function makeChat(options: {
  id?: string
  participants?: ChatParticipant[]
  unreadCount?: number
  presence?: Record<string, PresenceStatus>
}): Chat {
  return {
    id: options.id ?? "chat-1",
    participants: options.participants ?? [makeParticipant("peer-1")],
    unread_count: options.unreadCount ?? 0,
    created_at: "2026-12-01T09:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    presence: options.presence ?? {},
  }
}

function makeChatsResponse(
  items: Chat[],
  options?: { hasMore?: boolean; nextCursor?: string | null }
): ChatsListResponse {
  return {
    items,
    has_more: options?.hasMore ?? false,
    next_cursor: options?.nextCursor ?? null,
  }
}

function emitPresence(userId: string, active: boolean, lastSeen: string | null) {
  if (!mocks.onPresenceUpdate) {
    throw new Error("Expected onPresenceUpdate callback to be registered")
  }
  mocks.onPresenceUpdate(userId, active, lastSeen)
}

function getAbortSignalArg(callIndex: number): AbortSignal {
  const signal = mocks.getChats.mock.calls[callIndex]?.[2]
  if (!(signal instanceof AbortSignal)) {
    throw new Error(`Expected AbortSignal at chatApi.getChats call ${callIndex}`)
  }
  return signal
}

function createTestClient(gcTime = 0) {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime } },
  })
}

function ScreenChatsObserver({
  onRefetchReady,
}: {
  onRefetchReady: (refetch: () => Promise<unknown>) => void
}) {
  const queryClient = useQueryClient()
  const { refetch } = useQuery({
    ...chatsQueryOptions(queryClient),
    enabled: true,
  })
  useEffect(() => {
    onRefetchReady(() => refetch())
  }, [onRefetchReady, refetch])
  return null
}

function MessengerProbe({
  onValue,
}: {
  onValue: (value: ReturnType<typeof useMessenger>) => void
}) {
  const value = useMessenger()
  useEffect(() => {
    onValue(value)
  }, [onValue, value])
  return null
}

function mountWithScreenQuery(initialClient = createTestClient()) {
  let currentClient = initialClient
  let latest: ReturnType<typeof useMessenger> | null = null
  let triggerRefetch: (() => Promise<unknown>) | null = null

  const handleValue = (value: ReturnType<typeof useMessenger>) => {
    latest = value
  }
  const handleRefetchReady = (refetch: () => Promise<unknown>) => {
    triggerRefetch = refetch
  }

  const tree = () => (
    <QueryClientProvider client={currentClient}>
      <ScreenChatsObserver onRefetchReady={handleRefetchReady} />
      <MessengerProvider>
        <MessengerProbe onValue={handleValue} />
      </MessengerProvider>
    </QueryClientProvider>
  )

  const rendered = render(tree())

  const getLatest = () => {
    if (!latest) {
      throw new Error("Expected messenger context value to be available")
    }
    return latest
  }

  const refetchChats = () => {
    if (!triggerRefetch) {
      throw new Error("Expected screen refetch function to be ready")
    }
    return triggerRefetch()
  }

  const swapClient = (nextClient: QueryClient) => {
    currentClient = nextClient
    rendered.rerender(tree())
  }

  return {
    queryClient: initialClient,
    getLatest,
    refetchChats,
    swapClient,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.onPresenceUpdate = null
  mocks.useAuth.mockReturnValue({
    isAuth: true,
    user: { id: "user-a" },
    endExpiredSession: mocks.endExpiredSession,
  })
  mocks.useChatWebSocket.mockReturnValue({
    isConnected: true,
    tooManyTabs: false,
    admittedRoom: null,
    sendTyping: vi.fn(),
    sendJoin: vi.fn(),
    sendLeave: vi.fn(),
    getTypingUsersForChat: vi.fn().mockReturnValue([]),
  })
  mocks.getChats.mockReset()
  mocks.getChats.mockResolvedValue(makeChatsResponse([]))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("MessengerContext edge cases", () => {
  it("ignores fetch events from other chat queries during a chats refetch", async () => {
    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 1,
          presence: {
            "peer-1": { active: false, last_seen_at: "2026-12-01T10:00:00Z" },
          },
        }),
      ])
    )

    const { queryClient, getLatest, refetchChats } = mountWithScreenQuery()
    await waitFor(() =>
      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:00:00Z",
      })
    )

    const inFlightRefetch = deferred<ChatsListResponse>()
    const detailFetch = deferred<Chat>()
    mocks.getChats.mockReturnValueOnce(inFlightRefetch.promise)

    let refetchPromise: Promise<unknown> | undefined
    let detailPromise: Promise<Chat> | undefined
    try {
      act(() => {
        refetchPromise = refetchChats()
      })
      await waitFor(() => expect(mocks.getChats).toHaveBeenCalledTimes(2))

      act(() => {
        emitPresence("peer-1", true, null)
      })
      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })

      act(() => {
        detailPromise = queryClient.fetchQuery({
          queryKey: ["chats", "chat-1"],
          queryFn: () => detailFetch.promise,
        })
      })

      await act(async () => {
        inFlightRefetch.resolve(
          makeChatsResponse([
            makeChat({
              unreadCount: 2,
              presence: {
                "peer-1": { active: false, last_seen_at: "2026-12-01T10:02:00Z" },
              },
            }),
          ])
        )
        await refetchPromise
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(2))

      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })
    } finally {
      await act(async () => {
        inFlightRefetch.resolve(makeChatsResponse([]))
        detailFetch.resolve(makeChat({ id: "chat-1" }))
        await Promise.all([refetchPromise, detailPromise])
      })
      queryClient.clear()
    }
  })

  it("does not let a manual cache write consume an in-flight chats fetch sequence", async () => {
    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 1,
          presence: {
            "peer-1": { active: false, last_seen_at: "2026-12-01T10:00:00Z" },
          },
        }),
      ])
    )

    const { queryClient, getLatest, refetchChats } = mountWithScreenQuery()
    const inFlightRefetch = deferred<ChatsListResponse>()
    let refetchPromise: Promise<unknown> | undefined

    try {
      await waitFor(() =>
        expect(getLatest().presenceMap["peer-1"]).toEqual({
          active: false,
          last_seen_at: "2026-12-01T10:00:00Z",
        })
      )

      act(() => {
        emitPresence("peer-1", true, null)
      })
      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })

      mocks.getChats.mockReturnValueOnce(inFlightRefetch.promise)

      act(() => {
        refetchPromise = refetchChats()
      })
      await waitFor(() => expect(mocks.getChats).toHaveBeenCalledTimes(2))

      act(() => {
        queryClient.setQueryData<ChatsListResponse>(["chats"], (old) =>
          old
            ? {
                ...old,
                items: old.items.map((chat) =>
                  chat.id === "chat-1" ? { ...chat, unread_count: 5 } : chat
                ),
              }
            : old
        )
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(5))

      await act(async () => {
        inFlightRefetch.resolve(
          makeChatsResponse([
            makeChat({
              unreadCount: 9,
              presence: {
                "peer-1": { active: false, last_seen_at: "2026-12-01T10:05:00Z" },
              },
            }),
          ])
        )
        await refetchPromise
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(9))

      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:05:00Z",
      })
    } finally {
      await act(async () => {
        inFlightRefetch.resolve(makeChatsResponse([]))
        await refetchPromise
      })
      queryClient.clear()
    }
  })

  it("does not let a cache invalidation consume an in-flight chats fetch sequence", async () => {
    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 1,
          presence: {
            "peer-1": { active: false, last_seen_at: "2026-12-01T10:00:00Z" },
          },
        }),
      ])
    )

    const { queryClient, getLatest, refetchChats } = mountWithScreenQuery()
    const inFlightRefetch = deferred<ChatsListResponse>()
    let refetchPromise: Promise<unknown> | undefined

    try {
      await waitFor(() =>
        expect(getLatest().presenceMap["peer-1"]).toEqual({
          active: false,
          last_seen_at: "2026-12-01T10:00:00Z",
        })
      )

      act(() => {
        emitPresence("peer-1", true, null)
      })
      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })

      mocks.getChats.mockReturnValueOnce(inFlightRefetch.promise)

      act(() => {
        refetchPromise = refetchChats()
      })
      await waitFor(() => expect(mocks.getChats).toHaveBeenCalledTimes(2))

      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ["chats"], refetchType: "none" })
      })

      await act(async () => {
        inFlightRefetch.resolve(
          makeChatsResponse([
            makeChat({
              unreadCount: 2,
              presence: {
                "peer-1": { active: false, last_seen_at: "2026-12-01T10:05:00Z" },
              },
            }),
          ])
        )
        await refetchPromise
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(2))

      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:05:00Z",
      })
    } finally {
      await act(async () => {
        inFlightRefetch.resolve(makeChatsResponse([]))
        await refetchPromise
      })
      queryClient.clear()
    }
  })

  it("resubscribes to the new query client when QueryClientProvider swaps", async () => {
    const queryClientA = createTestClient(Infinity)
    const queryClientB = createTestClient(Infinity)
    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 1,
          presence: {
            "peer-1": { active: false, last_seen_at: "2026-12-01T10:00:00Z" },
          },
        }),
      ])
    )

    try {
      const { getLatest, swapClient } = mountWithScreenQuery(queryClientA)
      await waitFor(() =>
        expect(getLatest().presenceMap["peer-1"]).toEqual({
          active: false,
          last_seen_at: "2026-12-01T10:00:00Z",
        })
      )

      // useQuery stays bound to queryClientA in TanStack Query v5, while
      // MessengerProvider's cache subscription effect rebinds to queryClientB.
      swapClient(queryClientB)

      act(() => {
        emitPresence("peer-1", true, null)
      })
      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })

      await act(async () => {
        await queryClientB.fetchQuery({
          queryKey: ["chats"],
          queryFn: async () => makeChatsResponse([]),
        })
      })

      act(() => {
        queryClientA.setQueryData<ChatsListResponse>(
          ["chats"],
          makeChatsResponse([
            makeChat({
              unreadCount: 2,
              presence: {
                "peer-1": { active: false, last_seen_at: "2026-12-01T10:10:00Z" },
              },
            }),
          ])
        )
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(2))

      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:10:00Z",
      })
    } finally {
      queryClientA.clear()
      queryClientB.clear()
    }
  })

  it("unsubscribes from the previous query client cache after swapping clients", async () => {
    const queryClientA = createTestClient(Infinity)
    const queryClientB = createTestClient(Infinity)
    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 1,
          presence: {
            "peer-1": { active: false, last_seen_at: "2026-12-01T10:00:00Z" },
          },
        }),
      ])
    )

    try {
      const { getLatest, swapClient } = mountWithScreenQuery(queryClientA)
      await waitFor(() =>
        expect(getLatest().presenceMap["peer-1"]).toEqual({
          active: false,
          last_seen_at: "2026-12-01T10:00:00Z",
        })
      )

      // useQuery stays bound to queryClientA in TanStack Query v5, so refetching
      // queryClientA still delivers chatItems while its cache subscription is detached.
      swapClient(queryClientB)

      act(() => {
        emitPresence("peer-1", true, null)
      })
      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })

      mocks.getChats.mockResolvedValueOnce(
        makeChatsResponse([
          makeChat({
            unreadCount: 2,
            presence: {
              "peer-1": { active: false, last_seen_at: "2026-12-01T10:06:00Z" },
            },
          }),
        ])
      )

      await act(async () => {
        await queryClientA.refetchQueries({ queryKey: ["chats"] })
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(2))

      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })
    } finally {
      queryClientA.clear()
      queryClientB.clear()
    }
  })

  it("refreshes all loaded chat pages and forwards AbortSignal", async () => {
    const queryClient = createTestClient(Infinity)
    const initialChats = Array.from({ length: 21 }, (_, index) =>
      makeChat({ id: `chat-${index}`, unreadCount: 0 })
    )
    queryClient.setQueryData(
      ["chats"],
      makeChatsResponse(initialChats, { hasMore: true, nextCursor: "stale-cursor" })
    )

    const page1 = deferred<ChatsListResponse>()
    const page2 = deferred<ChatsListResponse>()
    const cancelledPage = deferred<ChatsListResponse>()
    mocks.getChats
      .mockReturnValueOnce(page1.promise)
      .mockReturnValueOnce(page2.promise)
      .mockReturnValueOnce(cancelledPage.promise)

    let latest: ReturnType<typeof useMessenger> | null = null
    const handleValue = (value: ReturnType<typeof useMessenger>) => {
      latest = value
    }
    const getLatest = () => {
      if (!latest) {
        throw new Error("Expected messenger context value to be available")
      }
      return latest
    }

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <MessengerProvider>
            <MessengerProbe onValue={handleValue} />
          </MessengerProvider>
        </QueryClientProvider>
      )

      await waitFor(() => expect(mocks.getChats).toHaveBeenCalledTimes(1))
      expect(mocks.getChats.mock.calls[0]?.[0]).toBeUndefined()
      expect(mocks.getChats.mock.calls[0]?.[1]).toBe(20)
      getAbortSignalArg(0)

      await act(async () => {
        page1.resolve(
          makeChatsResponse(initialChats.slice(0, 20), { hasMore: true, nextCursor: "page-2" })
        )
        await page1.promise
      })

      await waitFor(() => expect(mocks.getChats).toHaveBeenCalledTimes(2))
      expect(mocks.getChats.mock.calls[1]?.[0]).toBe("page-2")
      expect(mocks.getChats.mock.calls[1]?.[1]).toBe(20)
      getAbortSignalArg(1)

      await act(async () => {
        page2.resolve(
          makeChatsResponse([
            makeChat({
              id: "chat-20",
              unreadCount: 4,
              presence: {
                "page2-peer": { active: true, last_seen_at: null },
              },
            }),
          ])
        )
        await page2.promise
      })

      await waitFor(() => expect(getLatest().unreadCount).toBe(4))
      expect(getLatest().presenceMap["page2-peer"]).toEqual({ active: true, last_seen_at: null })

      act(() => {
        void queryClient.refetchQueries({ queryKey: ["chats"] })
      })
      await waitFor(() => expect(mocks.getChats).toHaveBeenCalledTimes(3))

      const abortSignal = getAbortSignalArg(2)
      expect(abortSignal.aborted).toBe(false)

      await act(async () => {
        await queryClient.cancelQueries({ queryKey: ["chats"] })
      })
      expect(abortSignal.aborted).toBe(true)
    } finally {
      page1.resolve(makeChatsResponse([]))
      page2.resolve(makeChatsResponse([]))
      cancelledPage.resolve(makeChatsResponse([]))
      queryClient.clear()
    }
  })

  it("refreshes LRU recency when a fetched chat updates a peer at 500 entries", async () => {
    const initialPresence: Record<string, PresenceStatus> = {}
    for (let index = 0; index < 500; index += 1) {
      initialPresence[`peer-${index}`] = { active: false, last_seen_at: "2026-12-01T10:00:00Z" }
    }
    mocks.getChats
      .mockResolvedValueOnce(
        makeChatsResponse([makeChat({ unreadCount: 1, presence: initialPresence })])
      )
      .mockResolvedValueOnce(
        makeChatsResponse([
          makeChat({
            unreadCount: 2,
            presence: {
              "peer-0": { active: true, last_seen_at: "2026-12-01T11:00:00Z" },
            },
          }),
        ])
      )
      .mockResolvedValueOnce(
        makeChatsResponse([
          makeChat({
            unreadCount: 3,
            presence: {
              "peer-500": { active: true, last_seen_at: "2026-12-01T11:05:00Z" },
            },
          }),
        ])
      )

    const { queryClient, getLatest, refetchChats } = mountWithScreenQuery()
    try {
      await waitFor(() => expect(Object.keys(getLatest().presenceMap)).toHaveLength(500))
      expect(getLatest().presenceMap["peer-0"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:00:00Z",
      })
      expect(getLatest().presenceMap["peer-499"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:00:00Z",
      })

      await act(async () => {
        await refetchChats()
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(2))
      expect(Object.keys(getLatest().presenceMap)).toHaveLength(500)
      expect(getLatest().presenceMap["peer-0"]).toEqual({
        active: true,
        last_seen_at: "2026-12-01T11:00:00Z",
      })
      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:00:00Z",
      })

      await act(async () => {
        await refetchChats()
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(3))
      expect(Object.keys(getLatest().presenceMap)).toHaveLength(500)
      expect(getLatest().presenceMap["peer-1"]).toBeUndefined()
      expect(getLatest().presenceMap["peer-0"]).toEqual({
        active: true,
        last_seen_at: "2026-12-01T11:00:00Z",
      })
      expect(getLatest().presenceMap["peer-2"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:00:00Z",
      })
      expect(getLatest().presenceMap["peer-500"]).toEqual({
        active: true,
        last_seen_at: "2026-12-01T11:05:00Z",
      })
    } finally {
      queryClient.clear()
    }
  })
})
