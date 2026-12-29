import { useMemo, useState, useEffect, useRef, type ReactNode } from "react"
import { focusManager, useQuery, useQueryClient } from "@tanstack/react-query"
import { useChatWebSocket } from "@/hooks/useChatWebSocket"
import { useProjectedMessengerChats } from "@/hooks/messengerProjection"
import { announceRoomRevocation } from "@/hooks/roomRevocation"
import { fetchLoadedChats } from "@/api/hooks/messenger"
import { messageEpochMicroseconds } from "@/utils/messageOrder"
import { useAuth } from "./AuthContext"
import type { PresenceStatus, ChatsListResponse, Chat } from "@/api/chat"

import { getUnreadChatCount, MessengerContext, useMessenger } from "./MessengerContextCore"

// Keep the public hook export source-compatible for feature code while the
// shell imports only the dependency-free core module.
export { useMessenger }

// A lost presence event is not repeated, so an open screen rereads the chat list
// now and then. It has its own timer: React Query restarts `refetchInterval` on
// every write to the cache, and live events write it all the time.
const CHAT_LIST_REFRESH_MS = 60_000

const createEmptyPresenceMap = (): Record<string, PresenceStatus> =>
  Object.create(null) as Record<string, PresenceStatus>

const isSafeId = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length < maxLength &&
  value !== "__proto__" &&
  value !== "prototype" &&
  !Object.hasOwn(Object.prototype, value)

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isValidPresenceStatus = (value: unknown): value is PresenceStatus =>
  isPlainObject(value) &&
  typeof value.active === "boolean" &&
  (value.last_seen_at === null ||
    (typeof value.last_seen_at === "string" && value.last_seen_at.length < 50))

const isNewerReadAt = (existing: string, incomingEpoch: bigint): boolean => {
  const existingEpoch = messageEpochMicroseconds(existing)
  return existingEpoch === null || incomingEpoch > existingEpoch
}

export function MessengerProvider({ children }: { children: ReactNode }) {
  const { isAuth, user, endExpiredSession } = useAuth()
  const queryClient = useQueryClient()
  const [presenceMap, setPresenceMap] =
    useState<Record<string, PresenceStatus>>(createEmptyPresenceMap)
  // Lighthouse measures the authenticated dashboard with a synthetic user,
  // but no realtime surface is visible there. Avoid opening a failed ticket /
  // WebSocket connection and hydrating the global chats list during that
  // critical startup window. URL_STATE_E2E explicitly opts realtime back in so
  // the dedicated messenger workflow keeps exercising the production contract.
  const realtimeEnabled =
    isAuth &&
    (import.meta.env.VITE_LHCI !== "true" || import.meta.env.VITE_LHCI_ENABLE_MESSENGER === "true")

  const sessionKey = isAuth ? (user?.id ?? "__authenticated__") : null
  const realtimeEnabledRef = useRef(realtimeEnabled)
  const prevSessionKeyRef = useRef(sessionKey)
  const presenceSeqRef = useRef(0)
  const wsPresenceSeqRef = useRef(new Map<string, number>())
  const inFlightFetchStartSeqRef = useRef(0)
  const latestFetchStartSeqRef = useRef(0)
  const MAX_PRESENCE_ENTRIES = 500

  // Track fetch starts from cache events so screen-owned queries stay ordered
  // against live presence updates even without owning the query function.
  useEffect(() => {
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.query.queryHash !== '["chats"]') return
      if (event.action.type === "fetch") {
        inFlightFetchStartSeqRef.current = ++presenceSeqRef.current
      } else if (event.action.type === "success" && !event.action.manual) {
        latestFetchStartSeqRef.current = inFlightFetchStartSeqRef.current
        inFlightFetchStartSeqRef.current = 0
      }
    })
  }, [queryClient])

  useEffect(() => {
    realtimeEnabledRef.current = realtimeEnabled
    if (!isAuth || prevSessionKeyRef.current !== sessionKey) {
      const hadSession = prevSessionKeyRef.current !== null
      prevSessionKeyRef.current = sessionKey
      wsPresenceSeqRef.current.clear()
      inFlightFetchStartSeqRef.current = 0
      latestFetchStartSeqRef.current = 0
      setPresenceMap(createEmptyPresenceMap())
      if (hadSession) {
        queryClient.removeQueries({ queryKey: ["chats"] })
      }
    }
  }, [isAuth, queryClient, realtimeEnabled, sessionKey])

  const socketState = useChatWebSocket({
    enabled: realtimeEnabled,
    // For the hook's self-echo guard (drops the sender's own
    // new_message/read echo that the room fan-out sends back).
    currentUserId: user?.id,
    onAuthError: endExpiredSession,
    onRoomAccessRevoked: announceRoomRevocation,
    onPresenceUpdate: (userId, active, lastSeen) => {
      if (!realtimeEnabledRef.current) return
      // Validate WebSocket payload before mutating React Query cache.
      // Guards against malformed or tampered presence messages from the WS server.
      const isValid =
        isSafeId(userId, 40) &&
        typeof active === "boolean" &&
        (lastSeen === null || (typeof lastSeen === "string" && lastSeen.length < 50))
      if (!isValid) return

      // Refresh insertion order for bounded LRU eviction.
      wsPresenceSeqRef.current.delete(userId)
      wsPresenceSeqRef.current.set(userId, ++presenceSeqRef.current)
      // The map held at most MAX entries before this event, which added one.
      if (wsPresenceSeqRef.current.size > MAX_PRESENCE_ENTRIES) {
        const oldestKey = wsPresenceSeqRef.current.keys().next().value!
        wsPresenceSeqRef.current.delete(oldestKey)
      }

      setPresenceMap((prev) => {
        const existing = prev[userId]
        if (existing && existing.active === active && existing.last_seen_at === lastSeen) {
          return prev
        }
        const next = Object.assign(createEmptyPresenceMap(), prev)
        delete next[userId]
        next[userId] = { active, last_seen_at: lastSeen }
        // Drop the oldest peers beyond the cap (none when at or below it).
        for (const oldest of Object.keys(next).slice(0, -MAX_PRESENCE_ENTRIES)) {
          delete next[oldest]
        }
        return next
      })

      // Also update the chats list cache to keep presence in sync (no-op when unmatched)
      queryClient.setQueryData<ChatsListResponse | undefined>(["chats"], (old) => {
        if (!old || !Array.isArray(old.items)) return old
        let changed = false
        const items = old.items.map((chat) => {
          if (!chat || typeof chat !== "object" || !Array.isArray(chat.participants)) {
            return chat
          }
          const participates = chat.participants.some((p) => p?.id === userId)
          if (!participates) return chat

          const prevEntry = isPlainObject(chat.presence) ? chat.presence[userId] : undefined
          if (prevEntry && prevEntry.active === active && prevEntry.last_seen_at === lastSeen) {
            return chat
          }

          changed = true
          const nextPresence = isPlainObject(chat.presence)
            ? Object.assign(createEmptyPresenceMap(), chat.presence)
            : createEmptyPresenceMap()
          nextPresence[userId] = { active, last_seen_at: lastSeen }
          return { ...chat, presence: nextPresence }
        })

        return changed ? { ...old, items } : old
      })
    },
    onRead: (chatId, userId, readAt) => {
      if (!realtimeEnabledRef.current) return
      if (!isSafeId(chatId, 64) || !isSafeId(userId, 64)) return
      if (typeof readAt !== "string" || readAt.length === 0 || readAt.length >= 64) return
      const incomingEpoch = messageEpochMicroseconds(readAt)
      if (incomingEpoch === null) return

      // Update single chat detail cache
      queryClient.setQueryData<Chat | undefined>(["chats", chatId], (old) => {
        if (!old || typeof old !== "object") return old
        const receipts = Array.isArray(old.read_receipts) ? old.read_receipts : []
        const existing = receipts.find((r) => r?.user_id === userId)
        if (existing && !isNewerReadAt(existing.last_read_at, incomingEpoch)) return old
        const newReceipts = existing
          ? receipts.map((r) => (r?.user_id === userId ? { ...r, last_read_at: readAt } : r))
          : [...receipts, { user_id: userId, last_read_at: readAt }]
        return { ...old, read_receipts: newReceipts }
      })

      // Update chats list cache (no-op when chat is absent)
      queryClient.setQueryData<ChatsListResponse | undefined>(["chats"], (old) => {
        if (!old || !Array.isArray(old.items)) return old
        let changed = false
        const items = old.items.map((chat) => {
          if (!chat || typeof chat !== "object" || chat.id !== chatId) return chat
          const receipts = Array.isArray(chat.read_receipts) ? chat.read_receipts : []
          const existing = receipts.find((r) => r?.user_id === userId)
          if (existing && !isNewerReadAt(existing.last_read_at, incomingEpoch)) return chat
          changed = true
          const newReceipts = existing
            ? receipts.map((r) => (r?.user_id === userId ? { ...r, last_read_at: readAt } : r))
            : [...receipts, { user_id: userId, last_read_at: readAt }]
          return { ...chat, read_receipts: newReceipts }
        })
        return changed ? { ...old, items } : old
      })
    },
  })
  const { isConnected, tooManyTabs, sendTyping, sendJoin, sendLeave, getTypingUsersForChat } =
    socketState

  const { data: canonicalChats, refetch: refetchChats } = useQuery({
    queryKey: ["chats"],
    queryFn: ({ signal }) => fetchLoadedChats(queryClient, signal),
    enabled: realtimeEnabled,
  })
  useEffect(() => {
    if (!realtimeEnabled) return
    let timer: number | undefined
    const stop = () => {
      window.clearInterval(timer)
      timer = undefined
    }
    // One timer at most, and none while the tab is hidden.
    const sync = () => {
      if (!focusManager.isFocused()) return stop()
      timer ??= window.setInterval(
        () => void refetchChats({ cancelRefetch: false }),
        CHAT_LIST_REFRESH_MS
      )
    }
    sync()
    const unsubscribe = focusManager.subscribe(sync)
    return () => {
      unsubscribe()
      stop()
    }
  }, [realtimeEnabled, refetchChats])
  const chatsData = useProjectedMessengerChats(canonicalChats, user?.id ?? null)

  const unreadCount = useMemo(() => getUnreadChatCount(chatsData?.items), [chatsData?.items])
  const chatItems = Array.isArray(chatsData?.items) ? chatsData.items : null

  // Initial presence map from fetched chats
  useEffect(() => {
    if (!isAuth || !chatItems) return

    setPresenceMap((prev) => {
      const next = Object.assign(createEmptyPresenceMap(), prev)
      let changed = false
      for (const chat of chatItems) {
        if (!chat || typeof chat !== "object" || !isPlainObject(chat.presence)) continue
        for (const id of Object.keys(chat.presence)) {
          if (!isSafeId(id, 40)) continue
          const status = chat.presence[id]
          if (!isValidPresenceStatus(status)) continue
          const wsSeq = wsPresenceSeqRef.current.get(id) ?? 0
          if (wsSeq > latestFetchStartSeqRef.current) continue
          const existing = next[id]
          if (
            existing &&
            existing.active === status.active &&
            existing.last_seen_at === status.last_seen_at
          ) {
            continue
          }
          delete next[id]
          next[id] = status
          changed = true
        }
      }
      if (!changed) return prev
      for (const oldest of Object.keys(next).slice(0, -MAX_PRESENCE_ENTRIES)) {
        delete next[oldest]
      }
      return next
    })
  }, [chatItems, isAuth])

  const value = useMemo(
    () => ({
      unreadCount,
      presenceMap,
      isConnected,
      tooManyTabs,
      sendTyping,
      sendJoin,
      sendLeave,
      getTypingUsersForChat,
    }),
    [
      unreadCount,
      presenceMap,
      isConnected,
      tooManyTabs,
      sendTyping,
      sendJoin,
      sendLeave,
      getTypingUsersForChat,
    ]
  )

  return <MessengerContext.Provider value={value}>{children}</MessengerContext.Provider>
}
