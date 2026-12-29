import { act, cleanup, render, waitFor } from "@testing-library/react"
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, ChatsListResponse, PresenceStatus } from "@/api/chat"
import type { ChatParticipant } from "@/api/generated"
import { announceRoomRevocation } from "@/hooks/roomRevocation"

type PresenceCallback = (userId: string, active: boolean, lastSeen: string | null) => void
type RoomRevokedCallback = (chatId: string) => void

const mocks = vi.hoisted(() => ({
  useChatWebSocket: vi.fn(),
  useAuth: vi.fn(),
  getChats: vi.fn(),
  endExpiredSession: vi.fn(),
  onPresenceUpdate: null as PresenceCallback | null,
  onAuthError: null as (() => void) | null,
  onRoomAccessRevoked: null as RoomRevokedCallback | null,
}))

vi.mock("@/hooks/useChatWebSocket", () => ({
  useChatWebSocket: (options: {
    onPresenceUpdate?: PresenceCallback
    onAuthError?: () => void
    onRoomAccessRevoked?: RoomRevokedCallback
  }) => {
    mocks.onPresenceUpdate = options.onPresenceUpdate ?? null
    mocks.onAuthError = options.onAuthError ?? null
    mocks.onRoomAccessRevoked = options.onRoomAccessRevoked ?? null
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

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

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

function makeChatsResponse(items: Chat[]): ChatsListResponse {
  return {
    items,
    has_more: false,
    next_cursor: null,
  }
}

function emitPresence(userId: string, active: boolean, lastSeen: string | null) {
  if (!mocks.onPresenceUpdate) {
    throw new Error("Expected onPresenceUpdate callback to be registered")
  }
  mocks.onPresenceUpdate(userId, active, lastSeen)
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

function mountWithScreenQuery() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  let latest: ReturnType<typeof useMessenger> | null = null
  let triggerRefetch: (() => Promise<unknown>) | null = null

  const handleValue = (value: ReturnType<typeof useMessenger>) => {
    latest = value
  }
  const handleRefetchReady = (refetch: () => Promise<unknown>) => {
    triggerRefetch = refetch
  }

  const tree = () => (
    <QueryClientProvider client={queryClient}>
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

  return {
    queryClient,
    getLatest,
    refetchChats,
    rerender: () => rendered.rerender(tree()),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  mocks.onPresenceUpdate = null
  mocks.onAuthError = null
  mocks.onRoomAccessRevoked = null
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
  mocks.getChats.mockResolvedValue(makeChatsResponse([]))
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("MessengerContext presence synchronization", () => {
  it("updates presence on screen-owned chats refetch after a live WS frame", async () => {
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

    const { getLatest, refetchChats } = mountWithScreenQuery()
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

    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 2,
          presence: {
            "peer-1": { active: false, last_seen_at: "2026-12-01T10:15:00Z" },
          },
        }),
      ])
    )

    await act(async () => {
      await refetchChats()
    })
    await waitFor(() => expect(getLatest().unreadCount).toBe(2))

    expect(getLatest().presenceMap["peer-1"]).toEqual({
      active: false,
      last_seen_at: "2026-12-01T10:15:00Z",
    })
  })

  it("keeps live WS presence over an older refetch after a manual cache update", async () => {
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

    const inFlightRefetch = createDeferred<ChatsListResponse>()
    mocks.getChats.mockReturnValueOnce(inFlightRefetch.promise)

    let refetchPromise: Promise<unknown> | undefined
    act(() => {
      refetchPromise = refetchChats()
    })
    await waitFor(() => expect(mocks.getChats).toHaveBeenCalledTimes(2))

    act(() => {
      emitPresence("peer-1", true, null)
    })
    expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })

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
              "peer-1": { active: false, last_seen_at: "2026-12-01T10:02:00Z" },
            },
          }),
        ])
      )
      await refetchPromise
    })
    await waitFor(() => expect(getLatest().unreadCount).toBe(9))

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["chats"], refetchType: "none" })
    })

    expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })
  })

  it("caps synced presence from chats at 500 entries and keeps the newest peers", async () => {
    const presence: Record<string, PresenceStatus> = {}
    for (let index = 0; index < 550; index += 1) {
      presence[`peer-${index}`] = { active: true, last_seen_at: null }
    }
    mocks.getChats.mockResolvedValueOnce(makeChatsResponse([makeChat({ presence })]))

    const { getLatest } = mountWithScreenQuery()
    await waitFor(() =>
      expect(getLatest().presenceMap["peer-549"]).toEqual({ active: true, last_seen_at: null })
    )

    expect(Object.keys(getLatest().presenceMap)).toHaveLength(500)
    for (let index = 0; index < 50; index += 1) {
      expect(getLatest().presenceMap[`peer-${index}`]).toBeUndefined()
    }
    for (let index = 50; index < 550; index += 1) {
      expect(getLatest().presenceMap[`peer-${index}`]).toEqual({
        active: true,
        last_seen_at: null,
      })
    }
  })

  it("keeps presenceMap reference when unchanged and updates on field changes", async () => {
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

    const { getLatest, refetchChats } = mountWithScreenQuery()
    await waitFor(() =>
      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:00:00Z",
      })
    )
    const initialPresenceMap = getLatest().presenceMap

    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 2,
          presence: {
            "peer-1": { active: false, last_seen_at: "2026-12-01T10:00:00Z" },
          },
        }),
      ])
    )
    await act(async () => {
      await refetchChats()
    })
    await waitFor(() => expect(getLatest().unreadCount).toBe(2))
    expect(getLatest().presenceMap).toBe(initialPresenceMap)

    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 3,
          presence: {
            "peer-1": { active: true, last_seen_at: "2026-12-01T10:00:00Z" },
          },
        }),
      ])
    )
    await act(async () => {
      await refetchChats()
    })
    await waitFor(() =>
      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: true,
        last_seen_at: "2026-12-01T10:00:00Z",
      })
    )
    const afterActiveChange = getLatest().presenceMap
    expect(afterActiveChange).not.toBe(initialPresenceMap)

    mocks.getChats.mockResolvedValueOnce(
      makeChatsResponse([
        makeChat({
          unreadCount: 4,
          presence: {
            "peer-1": { active: true, last_seen_at: "2026-12-01T10:20:00Z" },
          },
        }),
      ])
    )
    await act(async () => {
      await refetchChats()
    })
    await waitFor(() =>
      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: true,
        last_seen_at: "2026-12-01T10:20:00Z",
      })
    )
    expect(getLatest().presenceMap).not.toBe(afterActiveChange)
  })

  it("tracks a synchronous refetch started when removing chats on user switch", async () => {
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

    const { queryClient, getLatest, rerender } = mountWithScreenQuery()
    await waitFor(() =>
      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:00:00Z",
      })
    )

    const userBFetch = createDeferred<ChatsListResponse>()
    mocks.getChats.mockReturnValueOnce(userBFetch.promise)
    mocks.useAuth.mockReturnValue({
      isAuth: true,
      user: { id: "user-b" },
      endExpiredSession: mocks.endExpiredSession,
    })

    let removedHandled = false
    let syncFetchPromise: Promise<ChatsListResponse> | undefined
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (
        removedHandled ||
        event.type !== "removed" ||
        !Array.isArray(event.query.queryKey) ||
        event.query.queryKey[0] !== "chats"
      ) {
        return
      }
      removedHandled = true
      emitPresence("peer-1", true, null)
      syncFetchPromise = queryClient.fetchQuery(chatsQueryOptions(queryClient))
    })

    try {
      rerender()
      await waitFor(() => expect(removedHandled).toBe(true))
      expect(mocks.getChats).toHaveBeenCalledTimes(2)

      await act(async () => {
        userBFetch.resolve(
          makeChatsResponse([
            makeChat({
              unreadCount: 7,
              presence: {
                "peer-1": { active: false, last_seen_at: "2026-12-01T11:00:00Z" },
              },
            }),
          ])
        )
        await syncFetchPromise
      })
      await waitFor(() => expect(getLatest().unreadCount).toBe(7))

      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T11:00:00Z",
      })
    } finally {
      unsubscribe()
    }
  })

  it("wires onAuthError and onRoomAccessRevoked into useChatWebSocket", () => {
    mountWithScreenQuery()

    expect(mocks.onAuthError).toBe(mocks.endExpiredSession)
    expect(mocks.onRoomAccessRevoked).toBe(announceRoomRevocation)
  })

  it("keeps the 60s periodic chats refetch timer working with cache-event presence tracking", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 1, 10, 0, 0) })
    focusManager.setFocused(true)
    try {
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

      const { getLatest, queryClient } = mountWithScreenQuery()
      await act(() => vi.advanceTimersByTimeAsync(0))

      expect(mocks.getChats).toHaveBeenCalledTimes(1)
      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:00:00Z",
      })

      act(() => {
        emitPresence("peer-1", true, null)
      })
      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })

      const secondRefetch = createDeferred<ChatsListResponse>()
      mocks.getChats.mockReturnValueOnce(secondRefetch.promise)

      await act(() => vi.advanceTimersByTimeAsync(60_000))
      expect(mocks.getChats).toHaveBeenCalledTimes(2)

      await act(async () => {
        secondRefetch.resolve(
          makeChatsResponse([
            makeChat({
              unreadCount: 2,
              presence: {
                "peer-1": { active: false, last_seen_at: "2026-12-01T10:15:00Z" },
              },
            }),
          ])
        )
        await secondRefetch.promise
      })
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(queryClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.unread_count).toBe(2)
      expect(getLatest().unreadCount).toBe(2)
      expect(getLatest().presenceMap["peer-1"]).toEqual({
        active: false,
        last_seen_at: "2026-12-01T10:15:00Z",
      })

      const inFlightRefetch = createDeferred<ChatsListResponse>()
      mocks.getChats.mockReturnValueOnce(inFlightRefetch.promise)

      await act(() => vi.advanceTimersByTimeAsync(60_000))
      expect(mocks.getChats).toHaveBeenCalledTimes(3)

      act(() => {
        emitPresence("peer-1", true, null)
      })
      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })

      await act(async () => {
        inFlightRefetch.resolve(
          makeChatsResponse([
            makeChat({
              unreadCount: 3,
              presence: {
                "peer-1": { active: false, last_seen_at: "2026-12-01T10:16:00Z" },
              },
            }),
          ])
        )
        await inFlightRefetch.promise
      })
      await act(() => vi.advanceTimersByTimeAsync(0))

      expect(getLatest().unreadCount).toBe(3)
      expect(getLatest().presenceMap["peer-1"]).toEqual({ active: true, last_seen_at: null })
    } finally {
      cleanup()
      focusManager.setFocused(undefined)
      vi.useRealTimers()
    }
  })
})
