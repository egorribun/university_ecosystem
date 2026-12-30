import {
  useEffect,
  useRef,
  useCallback,
  useState,
  useSyncExternalStore,
  createContext,
  useContext,
} from "react"
import { type QueryClient, useQueryClient } from "@tanstack/react-query"
import {
  chatApi,
  type Chat,
  type Message,
  type MessagesListResponse,
  type ChatsListResponse,
} from "@/api/chat"
// Auth token storage handled natively via cookies
import { SEND_MESSAGE_MUTATION_KEY } from "@/hooks/sendMessageMutationKey"
import { NOTIFICATIONS_QUERY_KEY } from "@/hooks/useNotifications"
import { logError } from "@/app/logger"
import { compareMessageOrder, messageEpochMicroseconds } from "@/utils/messageOrder"
import { parseWsMessage, type WsClientHeartbeatPing } from "@/api/schemas/wsMessage"
import api, { getBackgroundRetryDelay } from "@/api/client"
import { isAxiosError } from "axios"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import {
  captureSessionEpoch,
  getSessionIdentitySnapshot,
  isCurrentBrowserSession,
} from "@/stores/sessionEpoch"
import { deniesChatAccess } from "@/api/hooks/messenger"
import {
  applyOwnReactionFrame,
  classifyMessengerServerEdit,
  confirmMessengerServerEdit,
  noteMessengerServerEdit,
} from "@/hooks/messengerProjection"
import {
  clearReplayCheckpoints,
  peekReplayCheckpoint,
  readAndTouchReplayCheckpoint,
  removeReplayCheckpoint,
  retainReplayCheckpoints,
  writeReplayCheckpoint,
  type ReplayCheckpoint,
} from "@/hooks/chatReplayCheckpoints"

// Reconnection configuration
function isPendingSendEcho(queryClient: QueryClient, chatId: unknown, content: unknown): boolean {
  return queryClient
    .getMutationCache()
    .findAll({ mutationKey: SEND_MESSAGE_MUTATION_KEY, status: "pending" })
    .some((mutation) => {
      const variables = mutation.state.variables as
        { chatId?: unknown; content?: unknown } | undefined
      return String(variables?.chatId) === String(chatId) && variables?.content === content
    })
}
const RECONNECT_BASE_DELAY_MS = 1000 // 1 second
const RECONNECT_MAX_DELAY_MS = 30000 // 30 seconds
// Reconnection retries back off exponentially up to RECONNECT_MAX_DELAY_MS and
// continue at that capped delay until the socket stays usable or auth fails.
// A short-lived open socket is not proof of recovery. Restore the retry budget
// only after one connection has remained usable for this stability window.
const RECONNECT_STABLE_RESET_MS = 30_000
const CLIENT_HEARTBEAT_INTERVAL_MS = 30_000
const CLIENT_HEARTBEAT_ACK_TIMEOUT_MS = 10_000
const CLIENT_HEARTBEAT_CLOSE_CODE = 4000
const CLIENT_HEARTBEAT_CLOSE_REASON = "heartbeat_timeout"
const REPLAY_UNAVAILABLE_CLOSE_CODE = 4002
const REPLAY_UNAVAILABLE_CLOSE_REASON = "replay_unavailable"
// ws-hub accepts the upgrade and then closes a connection over the per-user
// limit with this code and reason; it uses the code for a revoked session too.
const CONNECTION_LIMIT_CLOSE_CODE = 1008
const CONNECTION_LIMIT_CLOSE_REASON = "max connections per user reached"
// Legacy replay checkpoints may arrive once per stored event. The chat history
// endpoint is rate limited to five requests per minute and the query retries
// twice, so coalesce per room and allow at most one checkpoint refresh per minute.
const REPLAY_REST_RESYNC_MIN_INTERVAL_MS = 60_000
// The replay join limiter refills at one token per second with a burst of two.
// Wait just over one refill before making one same-socket retry.
const REPLAY_JOIN_RETRY_DELAY_MS = 1_050
// Extract magic number into named constant (
// convention). Typing indicator clears 3s after the last typing event from
// a peer; if peer continues typing, the next event resets the timeout.
const TYPING_INDICATOR_TIMEOUT_MS = 3000
const LIVE_MESSAGE_CACHE_LIMIT = 200
// Retain the 4096 most-recently-seen composite chat/message IDs. This is wide
// enough to bridge ordinary reconnect replay windows while keeping hook memory
// strictly bounded; LRU refresh protects IDs that are actively replayed.
const LIVE_MESSAGE_DEDUP_LIMIT = 4096

type ReplayIdentity = ReplayCheckpoint & { room: string }

function createHeartbeatNonce(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")
}

function joinFrame(chatId: string, checkpoint: ReplayCheckpoint | undefined, nonce?: string) {
  return {
    type: "join",
    room: chatId,
    ...(checkpoint === undefined ? {} : { resume_token: checkpoint.resumeToken }),
    ...(nonce === undefined ? {} : { payload: { admission_nonce: nonce } }),
  }
}

export function rememberLiveMessage(
  seenMessageIds: Set<string>,
  chatId: string,
  messageId: string
): boolean {
  const key = `${chatId}\u0000${messageId}`
  if (seenMessageIds.has(key)) {
    // Refresh duplicate entries so frequently replayed frames remain protected
    // when the bounded window evicts its least-recently-seen member.
    seenMessageIds.delete(key)
    seenMessageIds.add(key)
    return false
  }

  seenMessageIds.add(key)
  if (seenMessageIds.size > LIVE_MESSAGE_DEDUP_LIMIT) {
    seenMessageIds.delete(seenMessageIds.keys().next().value!)
  }
  return true
}

function messageHistoryCursor(message: Message): string {
  return `${messageEpochMicroseconds(message.created_at)!}:${message.id}`
}

// Per-message-type minimum interval (ms) for outgoing WS messages.
// Prevents a runaway component from flooding the server with typing events
const OUTGOING_RATE_LIMITS: Readonly<Record<string, number>> = {
  typing: 500, // at most one "typing" event per 500 ms
} as const

export function appendLiveMessageToCache(
  cached: MessagesListResponse,
  message: Message
): MessagesListResponse {
  const unorderedItems = [...cached.items, message]
  // An invalid timestamp makes ordering and a lossless recovery edge
  // unknowable. Preserve deterministic arrival order, but never relax the hard
  // memory bound; the hook forces an active history refetch to repair this
  // legacy/corrupt cache path. Wire frames are rejected earlier by Valibot.
  if (unorderedItems.some((item) => messageEpochMicroseconds(item.created_at) === null)) {
    if (unorderedItems.length <= LIVE_MESSAGE_CACHE_LIMIT) {
      return { ...cached, items: unorderedItems }
    }
    return {
      ...cached,
      items: unorderedItems.slice(-LIVE_MESSAGE_CACHE_LIMIT),
      has_more: true,
    }
  }

  // Backend history is ascending by (created_at, id). Insert a delayed live
  // frame at the same deterministic position without re-sorting existing items
  // or changing their object identity, preserving virtualizer scroll anchors.
  const insertionIndex = cached.items.findIndex(
    (cachedMessage) => compareMessageOrder(message, cachedMessage)! < 0
  )
  const items =
    insertionIndex < 0
      ? unorderedItems
      : [...cached.items.slice(0, insertionIndex), message, ...cached.items.slice(insertionIndex)]
  if (items.length <= LIVE_MESSAGE_CACHE_LIMIT) return { ...cached, items }

  const boundedItems = items.slice(-LIVE_MESSAGE_CACHE_LIMIT)
  const recoveryCursor = messageHistoryCursor(boundedItems[0]!)
  return {
    ...cached,
    items: boundedItems,
    has_more: true,
    next_cursor: recoveryCursor,
  }
}

/**
 * Calculate reconnection delay with full-jitter exponential backoff.
 */
export function calculateReconnectDelay(attempt: number): number {
  const base = Math.min(RECONNECT_BASE_DELAY_MS * Math.pow(2, attempt), RECONNECT_MAX_DELAY_MS)
  return Math.floor(Math.random() * base)
}

/**
 * Pure cache update for a chat-level `read` frame. Extracted as a module-level
 * function so the transformation remains directly testable independently of
 * the WebSocket ticket and transport machinery.
 *
 * The frame's `user_id` is the reader (the other participant). Only messages
 * not sent by the reader with `created_at <= read_at` flip to read with the
 * chat-level `read_at`. Cache is unchanged when `read_at` is missing or
 * unparseable, and messages with unparseable `created_at` are skipped.
 */
export function applyReadFrame(
  old: MessagesListResponse | undefined,
  frame: { user_id: string; read_at: string | null }
): MessagesListResponse | undefined {
  if (!old || !frame.read_at) return old
  const readAtEpoch = messageEpochMicroseconds(frame.read_at)
  if (readAtEpoch === null) return old
  let changed = false
  const items = old.items.map((m) => {
    if (m.sender_id === frame.user_id) return m
    const createdAtEpoch = messageEpochMicroseconds(m.created_at)
    if (createdAtEpoch === null || createdAtEpoch > readAtEpoch) return m
    const existingReadAtEpoch = m.read_at ? messageEpochMicroseconds(m.read_at) : null
    if (existingReadAtEpoch !== null && readAtEpoch < existingReadAtEpoch) return m
    if (m.read_status && existingReadAtEpoch !== null && readAtEpoch === existingReadAtEpoch) {
      return m
    }
    changed = true
    return { ...m, read_status: true, read_at: frame.read_at }
  })
  return changed ? { ...old, items } : old
}

/** The type of a chat as the list or the detail cache knows it; undefined when neither does. */
function cachedChatType(queryClient: QueryClient, chatId: string): Chat["chat_type"] {
  return (
    queryClient.getQueryData<ChatsListResponse>(["chats"])?.items.find((chat) => chat.id === chatId)
      ?.chat_type ?? queryClient.getQueryData<Chat>(["chats", chatId])?.chat_type
  )
}

function isEditFrameCurrent(
  current: Pick<Message, "content" | "edited_at" | "deleted_at">,
  frame: { content: string; edited_at: string }
): boolean {
  if (current.deleted_at) return false
  if (!current.edited_at) return true

  const currentTimestamp = messageEpochMicroseconds(current.edited_at)
  const incomingTimestamp = messageEpochMicroseconds(frame.edited_at)
  if (incomingTimestamp === null) return false
  if (currentTimestamp === null) return true
  return incomingTimestamp >= currentTimestamp
}

/**
 * Pure cache update for a non-stale `message_edited` frame. A tombstone
 * is terminal and an older edit timestamp cannot replace a newer cached version.
 */
export function applyMessageEditedFrame(
  old: MessagesListResponse | undefined,
  frame: { message_id: string; content: string; edited_at: string }
): MessagesListResponse | undefined {
  if (!old) return old
  return {
    ...old,
    items: old.items.map((m) =>
      m.id === frame.message_id && isEditFrameCurrent(m, frame)
        ? { ...m, content: frame.content, edited_at: frame.edited_at }
        : m
    ),
  }
}

/**
 * Pure cache update for a `message_deleted` frame. Soft-deletes the matching
 * message (stamps `deleted_at` and clears content and attachments) and clears
 * `reply_to` quotes pointing at the deleted message. Idempotent.
 */
export function applyMessageDeletedFrame(
  old: MessagesListResponse | undefined,
  frame: { message_id: string; deleted_at: string }
): MessagesListResponse | undefined {
  if (!old) return old
  return {
    ...old,
    items: old.items.map((m) => {
      if (m.id === frame.message_id) {
        return { ...m, deleted_at: m.deleted_at ?? frame.deleted_at, content: "", attachments: [] }
      }
      if (m.reply_to?.id === frame.message_id) {
        return {
          ...m,
          reply_to: {
            ...m.reply_to,
            content: "",
            deleted_at: m.reply_to.deleted_at ?? frame.deleted_at,
          },
        }
      }
      return m
    }),
  }
}

/**
 * Pure cache update for a `reaction_changed` DELTA frame. Patches the
 * matched message's reaction aggregate: added → +1 (or push {emoji, count:1,
 * reacted_by_me:false}); removed → -1 (drop when count hits 0). reacted_by_me is
 * left untouched — the frame's actor is never the current user (the case-handler
 * self-echo guard skips the actor, who already patched optimistically), and a
 * peer's reaction must not flip the viewer's own flag. Drift self-heals on refetch.
 */
export function applyReactionChangedFrame(
  old: MessagesListResponse | undefined,
  frame: { message_id: string; emoji: string; action: "added" | "removed" }
): MessagesListResponse | undefined {
  if (!old) return old
  return {
    ...old,
    items: old.items.map((m) => {
      if (m.id !== frame.message_id) return m
      const reactions = [...(m.reactions ?? [])]
      const idx = reactions.findIndex((r) => r.emoji === frame.emoji)
      const existing = reactions[idx] // idx === -1 → undefined (noUncheckedIndexedAccess)
      if (frame.action === "added") {
        if (existing) {
          reactions[idx] = { ...existing, count: existing.count + 1 }
        } else {
          reactions.push({ emoji: frame.emoji, count: 1, reacted_by_me: false })
        }
      } else if (existing) {
        const next = existing.count - 1
        if (next <= 0) {
          reactions.splice(idx, 1)
        } else {
          reactions[idx] = { ...existing, count: next }
        }
      }
      return { ...m, reactions }
    }),
  }
}

export interface UseChatWebSocketOptions {
  enabled?: boolean
  // The current user's id, used to recognize self-echoes: the
  // NATS→ws-hub→room fan-out has no per-recipient exclusion, so the
  // sender receives its own new_message/read frame back. Own new_message frames
  // reconcile against pending sends; own read frames clear chat unread counts
  // and refresh notifications without flipping peer receipts. Threaded from
  // useAuth via MessengerContext.
  currentUserId?: string
  // Chat-level read receipt: (chatId, readerId, readAt).
  onRead?: (chatId: string, userId: string, readAt: string | null) => void
  onPresenceUpdate?: (userId: string, active: boolean, lastSeen: string | null) => void
  // Called when /ws/ticket responds 401 so the caller can end the expired session.
  onAuthError?: () => void
  /** The hub removed this account from the room of this chat. */
  onRoomAccessRevoked?: (chatId: string) => void
}

interface TypingUser {
  userId: string
  userName: string
  timeout: ReturnType<typeof setTimeout>
}

interface ReplayRestRecoveryState {
  pending: boolean
  refreshing: boolean
  nextAllowedAt: number
  timer: ReturnType<typeof setTimeout> | undefined
  owns: () => boolean
}

/**
 * Fix: useSyncExternalStore for robust WS connection state.
 *
 * Replaced manual useRef/useEffect connection tracking with an external
 * store pattern. This natively handles React Strict Mode double-mounts
 * without complex internal flags and ensures consistent 'isConnected' state
 * across all consuming components.
 */
class WebSocketStore {
  private isConnected = false
  // The server turned this tab away: the user has too many connections.
  private tooManyTabs = false
  private listeners: Set<() => void> = new Set()

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = () => this.isConnected

  getTooManyTabs = () => this.tooManyTabs

  setConnected(status: boolean) {
    if (this.isConnected === status) return
    this.isConnected = status
    this.emitChange()
  }

  setTooManyTabs(refused: boolean) {
    this.tooManyTabs = refused
    this.emitChange()
  }

  private emitChange() {
    for (const listener of this.listeners) listener()
  }
}

import { createElement } from "react"

export const WebSocketStoreContext = createContext<WebSocketStore | null>(null)

export function WebSocketProvider({ children }: { children: React.ReactNode }) {
  const [store] = useState(() => new WebSocketStore())
  return createElement(WebSocketStoreContext.Provider, { value: store }, children)
}
const noop = () => {}

/** A value created once per hook instance (a stable callback without dependencies). */
function useConstant<T>(create: () => T): T {
  return useState(create)[0]
}

export function useChatWebSocket({
  enabled = true,
  currentUserId,
  // Absent callbacks default to a no-op so every event can invoke its handler.
  onRead = noop,
  onPresenceUpdate = noop,
  onAuthError = noop,
  onRoomAccessRevoked = noop,
}: UseChatWebSocketOptions) {
  const wsStore = useContext(WebSocketStoreContext)
  if (!wsStore) {
    throw new Error("useChatWebSocket must be used within a WebSocketProvider")
  }

  const wsRef = useRef<WebSocket | null>(null)
  const heartbeatCleanupRef = useRef<(() => void) | null>(null)
  const socketAccountEpochRef = useRef(-1)
  const socketOpenedAtRef = useRef<{ socket: WebSocket; openedAt: number } | null>(null)
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const reconnectAttemptRef = useRef(0)
  // The controller of the ticket request in flight, if any.
  const ticketRequestRef = useRef<AbortController | null>(null)

  // Subscribe to external store for connection state
  // 3rd arg getServerSnapshot returns `false` — no WS connection
  // exists server-side, so SSR-rendered consumers (MessengerProvider via
  // AppProviders chain in __root.tsx RootComponent) see disconnected state.
  // Without this arg, React 19 throws "Missing getServerSnapshot, which is
  // required for server-rendered content" at module evaluation time.
  const isConnected = useSyncExternalStore(wsStore.subscribe, wsStore.getSnapshot, () => false)
  const tooManyTabs = useSyncExternalStore(wsStore.subscribe, wsStore.getTooManyTabs, () => false)

  const [typingUsers, setTypingUsers] = useState<Map<string, TypingUser>>(new Map())
  // Timer ownership must not depend on React executing a state updater during cleanup.
  const typingUsersRef = useRef<Map<string, TypingUser>>(new Map())
  const queryClient = useQueryClient()
  const lastSentRef = useRef<Map<string, number>>(new Map())
  // No typing signal goes out for any chat before this time (ms since the epoch):
  // the server limited the last one and asked to wait. Cleared with the account.
  const typingResumeAtRef = useRef(0)

  const onReadRef = useRef(onRead)
  const onPresenceUpdateRef = useRef(onPresenceUpdate)
  const onAuthErrorRef = useRef(onAuthError)
  const onRoomAccessRevokedRef = useRef(onRoomAccessRevoked)
  // Unset (falsy) until the mount effect runs.
  const mountedRef = useRef<boolean | undefined>(undefined)
  // Assigned by the first effect before the connection effect can schedule a
  // retry. Avoid a never-invoked placeholder callback in the runtime graph.
  const connectRef = useRef<() => void>(null!)
  // Latest current-user id (self-echo guard) + the room this client
  // should be joined to (re-sent on every (re)connect in ws.onopen, since
  // ws-hub room membership is per-connection).
  const currentUserIdRef = useRef(currentUserId)
  const transportEnabledRef = useRef(enabled)
  const socketAdmissionRef = useRef<{
    socket: WebSocket
    identity: string
    nonces: Set<string>
  } | null>(null)
  const admissionAttemptRef = useRef<{
    socket: WebSocket
    room: string
    nonce: string
    identity: string
    sent: boolean
    accepted: boolean
  } | null>(null)
  // Changes only at account boundaries, not ordinary reconnects of the same account.
  const accountEpochRef = useRef(0)
  const lastConnectedAccountEpochRef = useRef<number | null>(null)
  const activeRoomRef = useRef<string | null>(null)
  const revocationCheckSeqRef = useRef(0)
  const pendingRevocationChecksRef = useRef(new Map<string, number>())
  const notificationInvalidationRef = useConstant(() => {
    let scheduled = false
    let generation = 0
    const schedule = () => {
      if (scheduled) return
      scheduled = true
      const scheduledGeneration = generation
      queueMicrotask(() => {
        if (scheduledGeneration !== generation) return
        scheduled = false
        void queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
      })
    }
    const cancel = (markPendingStale: boolean) => {
      const hadScheduled = scheduled
      generation += 1
      scheduled = false
      if (markPendingStale && hadScheduled) {
        void queryClient.invalidateQueries({
          queryKey: NOTIFICATIONS_QUERY_KEY,
          refetchType: "none",
        })
      }
    }
    return { schedule, cancel }
  })
  const lastResumeJoinRef = useRef<{
    socket: WebSocket
    room: string
    checkpoint: ReplayCheckpoint
  } | null>(null)
  const replayRestRecoveryRef = useConstant(() => {
    const rooms = new Map<string, ReplayRestRecoveryState>()
    const markStale = (chatId: string) => {
      void queryClient.invalidateQueries({ queryKey: ["messages", chatId], refetchType: "none" })
      void queryClient.invalidateQueries({ queryKey: ["chats"], refetchType: "none" })
    }
    const runPendingRefresh = (chatId: string, state: ReplayRestRecoveryState) => {
      if (rooms.get(chatId) !== state) return
      state.timer = undefined
      if (!state.pending || !mountedRef.current || !transportEnabledRef.current || !state.owns()) {
        if (state.pending) markStale(chatId)
        rooms.delete(chatId)
        return
      }

      const delay = Math.max(0, state.nextAllowedAt - Date.now())
      if (delay > 0) {
        state.timer = setTimeout(() => runPendingRefresh(chatId, state), delay)
        return
      }

      state.pending = false
      state.refreshing = true
      state.nextAllowedAt = Date.now() + REPLAY_REST_RESYNC_MIN_INTERVAL_MS
      const earlier = queryClient.getQueryState(["messages", chatId])
      const sharesEarlierRequest = earlier?.fetchStatus === "fetching" && earlier.data === undefined
      const ownsForRun = state.owns
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["messages", chatId],
          refetchType: "active",
        }),
        queryClient.invalidateQueries({ queryKey: ["chats"], refetchType: "active" }),
      ])
        .then(() => {
          if (
            !sharesEarlierRequest ||
            rooms.get(chatId) !== state ||
            !mountedRef.current ||
            !transportEnabledRef.current ||
            !ownsForRun()
          ) {
            return
          }
          return queryClient.invalidateQueries({
            queryKey: ["messages", chatId],
            refetchType: "active",
          })
        })
        .catch(() => undefined)
        .finally(() => {
          if (rooms.get(chatId) !== state) return
          state.refreshing = false
          const cooldownDelay = Math.max(0, state.nextAllowedAt - Date.now())
          // This timer either starts one trailing refresh at the cooldown
          // boundary or releases the per-room rate-limit state. Starting the
          // refresh here avoids scheduling a second zero-delay timer at the
          // same fake-clock boundary.
          state.timer = setTimeout(() => runPendingRefresh(chatId, state), cooldownDelay)
        })
    }
    // An echo is one known missing message, so it does not wait for the cooldown.
    const schedule = (chatId: string, echoOwner?: () => boolean) => {
      const owns = echoOwner ?? (() => true)
      let state = rooms.get(chatId)
      if (!state) {
        state = { pending: false, refreshing: false, nextAllowedAt: 0, timer: undefined, owns }
        rooms.set(chatId, state)
      }
      state.owns = owns
      state.pending = true
      if (echoOwner) {
        state.nextAllowedAt = 0
        clearTimeout(state.timer)
        state.timer = undefined
      }
      if (state.refreshing || state.timer !== undefined) return

      const delay = Math.max(0, state.nextAllowedAt - Date.now())
      state.timer = setTimeout(() => runPendingRefresh(chatId, state!), delay)
    }
    const clear = (markPendingStale = false) => {
      for (const [chatId, state] of rooms) {
        if (markPendingStale && state.pending) markStale(chatId)
        clearTimeout(state.timer)
      }
      rooms.clear()
    }
    return { schedule, clear, dispose: () => clear(true) }
  })
  // Only an observed rejection creates recovery debt. A quiet resumed room has
  // no completion ACK, so an ordinary pending join must not inhibit liveness.
  const replayRejectionRef = useRef<ReplayIdentity | null>(null)
  // At-least-once delivery can replay a message after it has left the smaller
  // render cache. Keep transport deduplication independent and bounded for the
  // complete authenticated hook session, including reconnects.
  const seenMessageIdsRef = useRef<Set<string>>(new Set())
  const suppressedEchoesRef = useRef<Map<string, { ids: Set<string>; owns: () => boolean }>>(
    new Map()
  )
  const seenMessageSessionRef = useRef(currentUserId)

  // Invalidate old-account callbacks during commit, before passive reconnect effects.
  useIsomorphicLayoutEffect(() => {
    if (seenMessageSessionRef.current !== currentUserId) {
      accountEpochRef.current += 1
      notificationInvalidationRef.cancel(false)
      clearReplayCheckpoints(seenMessageSessionRef.current)
      seenMessageIdsRef.current.clear()
      suppressedEchoesRef.current.clear()
      replayRestRecoveryRef.clear()
      pendingRevocationChecksRef.current.clear()
      seenMessageSessionRef.current = currentUserId
      activeRoomRef.current = null
      lastConnectedAccountEpochRef.current = null
      lastSentRef.current.clear()
      typingResumeAtRef.current = 0
      reconnectAttemptRef.current = 0
      replayRejectionRef.current = null
    }
    onReadRef.current = onRead
    onPresenceUpdateRef.current = onPresenceUpdate
    onAuthErrorRef.current = onAuthError
    onRoomAccessRevokedRef.current = onRoomAccessRevoked
    currentUserIdRef.current = currentUserId
    transportEnabledRef.current = enabled
  })

  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      replayRestRecoveryRef.dispose()
    }
  }, [])

  useEffect(() => retainReplayCheckpoints(currentUserId), [currentUserId])

  useEffect(() => {
    const suppressedEchoes = suppressedEchoesRef.current
    const markSuppressedStale = () => {
      if (suppressedEchoes.size === 0) return
      const pendingChatIds = [...suppressedEchoes.keys()]
      suppressedEchoes.clear()
      for (const chatId of pendingChatIds) {
        void queryClient.invalidateQueries({
          queryKey: ["messages", chatId],
          refetchType: "none",
        })
      }
      void queryClient.invalidateQueries({ queryKey: ["chats"], refetchType: "none" })
    }
    if (!enabled) {
      markSuppressedStale()
      return
    }
    const unsubscribe = queryClient.getMutationCache().subscribe((event) => {
      if (
        suppressedEchoes.size === 0 ||
        !mountedRef.current ||
        !transportEnabledRef.current ||
        event.type !== "updated" ||
        (event.action.type !== "success" && event.action.type !== "error")
      ) {
        return
      }
      const pendingChatIds = new Set<string>()
      for (const mutation of queryClient
        .getMutationCache()
        .findAll({ mutationKey: SEND_MESSAGE_MUTATION_KEY, status: "pending" })) {
        const variables = mutation.state.variables as { chatId?: unknown } | undefined
        if (variables?.chatId !== undefined) pendingChatIds.add(String(variables.chatId))
      }
      for (const [chatId, { ids, owns }] of [...suppressedEchoes.entries()]) {
        if (pendingChatIds.has(chatId)) continue
        suppressedEchoes.delete(chatId)
        if (!owns()) continue
        const items =
          queryClient.getQueryData<MessagesListResponse>(["messages", chatId])?.items ?? []
        if ([...ids].some((id) => !items.some((message) => message.id === id))) {
          replayRestRecoveryRef.schedule(chatId, owns)
        }
      }
    })
    return () => {
      unsubscribe()
      markSuppressedStale()
    }
  }, [queryClient, enabled, currentUserId, replayRestRecoveryRef])

  const sendRoomJoin = useConstant(
    () =>
      (
        ws: WebSocket,
        room: string,
        checkpoint = readAndTouchReplayCheckpoint(currentUserIdRef.current, room)
      ) => {
        lastResumeJoinRef.current = null
        admissionAttemptRef.current = null
        const socketAdmission = socketAdmissionRef.current
        let nonce: string | undefined
        if (
          currentUserIdRef.current &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(room) &&
          socketAdmission?.socket === ws &&
          socketAdmission.nonces.size < 64 &&
          socketAdmission.identity === getSessionIdentitySnapshot() &&
          isCurrentBrowserSession()
        ) {
          try {
            const candidate = createHeartbeatNonce()
            if (
              !socketAdmission.nonces.has(candidate) &&
              socketAdmission.identity === getSessionIdentitySnapshot() &&
              isCurrentBrowserSession()
            ) {
              socketAdmission.nonces.add(candidate)
              nonce = candidate
            }
          } catch {
            // Preserve the old join when secure nonce generation is unavailable.
          }
        }
        if (
          wsRef.current !== ws ||
          activeRoomRef.current !== room ||
          !mountedRef.current ||
          !transportEnabledRef.current ||
          socketAccountEpochRef.current !== accountEpochRef.current
        )
          return
        const attempt =
          nonce === undefined || !socketAdmission
            ? null
            : {
                socket: ws,
                room,
                nonce,
                identity: socketAdmission.identity,
                sent: false,
                accepted: false,
              }
        admissionAttemptRef.current = attempt
        try {
          ws.send(JSON.stringify(joinFrame(room, checkpoint, nonce)))
        } catch (error) {
          if (admissionAttemptRef.current === attempt) admissionAttemptRef.current = null
          throw error
        }
        if (attempt && admissionAttemptRef.current === attempt) attempt.sent = true
        if (checkpoint !== undefined) {
          lastResumeJoinRef.current = { socket: ws, room, checkpoint }
        }
      }
  )

  const openSocketForCurrentAccount = useConstant(() => () => {
    const ws = wsRef.current
    return mountedRef.current &&
      transportEnabledRef.current &&
      socketAccountEpochRef.current === accountEpochRef.current &&
      ws?.readyState === WebSocket.OPEN
      ? ws
      : null
  })

  const verifyRoomRevocation = useConstant(
    () => (ws: WebSocket, revokedRoom: string, userId: string | undefined) => {
      const accountEpoch = accountEpochRef.current
      const ownsBrowserSession = captureSessionEpoch()
      const token = ++revocationCheckSeqRef.current
      pendingRevocationChecksRef.current.set(revokedRoom, token)
      void chatApi
        .getCurrentChat(revokedRoom)
        .then(
          () => "member" as const,
          (error: unknown) => {
            if (isAxiosError(error) && error.response?.status === 401) {
              return "unauthorized" as const
            }
            return deniesChatAccess(error) ? ("denied" as const) : ("member" as const)
          }
        )
        .then((outcome) => {
          if (
            !mountedRef.current ||
            accountEpochRef.current !== accountEpoch ||
            !ownsBrowserSession() ||
            pendingRevocationChecksRef.current.get(revokedRoom) !== token
          ) {
            return
          }
          pendingRevocationChecksRef.current.delete(revokedRoom)
          if (outcome === "unauthorized") {
            onAuthErrorRef.current()
            return
          }
          if (outcome === "denied") {
            removeReplayCheckpoint(userId, revokedRoom)
            if (activeRoomRef.current === revokedRoom) {
              activeRoomRef.current = null
              const liveWs = openSocketForCurrentAccount()
              if (liveWs && liveWs !== ws) {
                try {
                  liveWs.send(JSON.stringify({ type: "leave", room: revokedRoom }))
                } catch {
                  /* WS closed — ws-hub strips room membership on disconnect anyway */
                }
              }
            }
            if (admissionAttemptRef.current?.room === revokedRoom) {
              admissionAttemptRef.current = null
            }
            void queryClient.invalidateQueries({
              queryKey: ["messages", revokedRoom],
              refetchType: "active",
            })
            return
          }
          if (openSocketForCurrentAccount() !== ws || activeRoomRef.current !== revokedRoom) {
            return
          }
          try {
            sendRoomJoin(ws, revokedRoom)
          } catch {
            /* WS closed between the ownership check and send — onopen re-joins */
          }
        })
    }
  )

  // A message published after a join frame was sent but before the server commits
  // the join is never delivered to that socket, and a history request that began
  // earlier may not contain it either. Once the join is confirmed, ask for the
  // room's history again. The query merges the page into its live cache by id, so
  // rows neither duplicate nor reorder. Only an observed (open) history is fetched;
  // any other cached copy is just marked stale.
  const resyncAdmittedRoom = useConstant(
    () => (room: string, stillCurrent: () => boolean | undefined) => {
      const filters = { queryKey: ["messages", room], refetchType: "active" } as const
      const earlier = queryClient.getQueryState(filters.queryKey)
      // A refetch cancels a running request that already has data and starts a new
      // one. A running request without data is shared instead, and it began before
      // the join committed, so it is repeated once it settles.
      const sharesEarlierRequest = earlier?.fetchStatus === "fetching" && earlier.data === undefined
      const refresh = queryClient.invalidateQueries(filters)
      if (!sharesEarlierRequest) return
      void refresh.then(() => {
        if (stillCurrent()) void queryClient.invalidateQueries(filters)
      })
    }
  )

  const hasReplayRejection = useConstant(() => () => {
    const rejection = replayRejectionRef.current
    if (rejection === null) return false
    const checkpoint = peekReplayCheckpoint(currentUserIdRef.current, rejection.room)
    if (
      checkpoint?.sequence === rejection.sequence &&
      checkpoint.resumeToken === rejection.resumeToken
    ) {
      return true
    }
    replayRejectionRef.current = null
    return false
  })

  const cleanup = useConstant(() => () => {
    lastResumeJoinRef.current = null
    admissionAttemptRef.current = null
    socketAdmissionRef.current = null
    clearTimeout(reconnectTimeoutRef.current)
    reconnectTimeoutRef.current = undefined
    heartbeatCleanupRef.current?.()
    heartbeatCleanupRef.current = null
    socketOpenedAtRef.current = null
    typingUsersRef.current.forEach((user) => clearTimeout(user.timeout))
    const empty = new Map<string, TypingUser>()
    typingUsersRef.current = empty
    setTypingUsers(empty)
  })

  // Records the latest word on the limit. What follows a refusal gets the whole
  // retry budget again, however many attempts were turned away.
  const noteRefusal = useConstant(() => (refused: boolean) => {
    if (!refused && wsStore.getTooManyTabs()) reconnectAttemptRef.current = 0
    wsStore.setTooManyTabs(refused)
  })

  const scheduleReconnect = useConstant(() => (closeCode: number) => {
    // Normal completion and authentication failures remain terminal. Heartbeat
    // timeouts and unavailable replay use retryable client-owned close codes.
    if (closeCode === 1000 || closeCode === 4001 || closeCode === 4003) return
    const delay = calculateReconnectDelay(reconnectAttemptRef.current)
    reconnectAttemptRef.current += 1
    reconnectTimeoutRef.current = setTimeout(() => {
      reconnectTimeoutRef.current = undefined
      connectRef.current()
    }, delay)
  })

  const finishOwnedTransport = useConstant(
    () =>
      (
        ws: WebSocket,
        closeCode: number,
        closeTransport: boolean,
        closeReason = CLIENT_HEARTBEAT_CLOSE_REASON
      ) => {
        if (wsRef.current !== ws) return
        socketOpenedAtRef.current = null
        wsRef.current = null
        noteRefusal(
          closeCode === CONNECTION_LIMIT_CLOSE_CODE && closeReason === CONNECTION_LIMIT_CLOSE_REASON
        )
        wsStore.setConnected(false)
        cleanup()

        if (closeTransport) {
          try {
            ws.close(closeCode, closeReason)
          } catch {
            // The socket may have failed between the watchdog check and close.
          }
        }
        scheduleReconnect(closeCode)
      }
  )

  const connect = useCallback(() => {
    const accountEpoch = accountEpochRef.current
    const admissionIdentity = getSessionIdentitySnapshot()
    const ownsAccount = () =>
      mountedRef.current &&
      currentUserIdRef.current === currentUserId &&
      accountEpochRef.current === accountEpoch
    const ownsSession = () => ownsAccount() && transportEnabledRef.current
    if (!enabled || !ownsSession() || navigator.onLine === false) return

    if (
      ticketRequestRef.current ||
      (wsRef.current && wsRef.current.readyState !== WebSocket.CLOSED)
    ) {
      return
    }
    // A manual or debt-free online restart supersedes any reserved backoff.
    // Retire it before a failed ticket can install a newer reservation.
    clearTimeout(reconnectTimeoutRef.current)
    reconnectTimeoutRef.current = undefined
    const ticketController = new AbortController()
    ticketRequestRef.current = ticketController

    // Fetch a short-lived upgrade ticket
    // before opening the WebSocket.  This eliminates the JWT from the URL and
    // from Sec-WebSocket-Protocol headers (which are written to proxy logs).
    //
    // Flow: POST /ws/ticket → { ticket, expires_in: 15 }
    //       new WebSocket(`${wsUrl}?ticket=${ticket}`)
    //
    // The ticket is single-use and expires after 15s — it is consumed atomically
    // by the server on the first upgrade attempt, preventing replay.
    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:"
    const baseWsUrl = `${wsProtocol}//${window.location.host}/ws/chat`

    void (async () => {
      // Upgrade tickets are mandatory: ws-hub rejects WS connections without a valid ticket.
      // Error handling is now explicit:
      //   • 401 / 403 → session expired or revoked; do NOT connect.
      //   • Other non-2xx (5xx, network error) → transient; schedule a backoff reconnect.
      // The previous "fall through to cookie-auth" comment was incorrect — the server
      // does NOT accept cookie-only upgrades.
      let ticket: string
      // AbortController for cleanup on unmount;: 5s timeout
      const ticketTimeout = setTimeout(() => {
        ticketController.abort()
      }, 5000)
      try {
        // Use axios instead of fetch so CSRF header (X-CSRF-Token)
        // is automatically attached from the csrf_token cookie.
        // baseURL: "" prevents axios from prepending /api/v1 — the /ws/ticket
        // endpoint lives outside the API prefix (nginx /ws/ location block).
        const resp = await api.post<{ ticket: string; expires_in: number }>(
          "/ws/ticket",
          undefined,
          { signal: ticketController.signal, baseURL: "" }
        )
        ticket = resp.data.ticket
      } catch (e: unknown) {
        // A disconnect (including unmount) aborts the request it supersedes and
        // releases it first; only the ticket timeout aborts the request it owns.
        if (!ownsSession() || ticketRequestRef.current !== ticketController) return
        const axiosErr = e as { response?: { status: number } }
        const status = axiosErr?.response?.status
        // Whatever stopped this attempt, it was not the connection limit.
        noteRefusal(false)
        if (status === 401 || status === 403) {
          // Session expired or revoked — do not attempt to connect.
          logError("[WebSocket] Session invalid (status %s); aborting connection.", status)
          if (status === 401) {
            onAuthErrorRef.current()
          }
        } else {
          // Transient server/network error — schedule backoff reconnect.
          if (navigator.onLine === false) return
          logError("[WebSocket] Ticket fetch failed; will retry.", e)
          const delay = calculateReconnectDelay(reconnectAttemptRef.current)
          reconnectAttemptRef.current += 1
          reconnectTimeoutRef.current = setTimeout(() => {
            reconnectTimeoutRef.current = undefined
            connectRef.current()
          }, delay)
        }
        return
      } finally {
        clearTimeout(ticketTimeout) //: clean up timeout
        // A disconnect or a newer request may own the ref by now; release it
        // only while it still belongs to this request.
        if (ticketRequestRef.current === ticketController) {
          ticketRequestRef.current = null
        }
      }

      // Disconnecting (also on unmount or when disabled) aborts the request,
      // as does the ticket timeout; only a live request may open a socket.
      if (ticketController.signal.aborted || !ownsSession()) return

      try {
        const ws = new WebSocket(`${baseWsUrl}?ticket=${encodeURIComponent(ticket)}`)
        wsRef.current = ws
        socketAccountEpochRef.current = accountEpoch
        socketAdmissionRef.current = { socket: ws, identity: admissionIdentity, nonces: new Set() }
        const ownsTransport = () => ownsSession() && wsRef.current === ws
        let pendingHeartbeatNonce: string | null = null
        let heartbeatInterval: ReturnType<typeof setInterval> | undefined
        let heartbeatAckTimeout: ReturnType<typeof setTimeout> | undefined
        let heartbeatPaused = false
        let replayJoinRetryTimeout: ReturnType<typeof setTimeout> | undefined
        let replayJoinRetryAttempted = false
        let replayJoinRetryIdentity: ReplayIdentity | undefined

        const clearHeartbeatTimers = () => {
          clearInterval(heartbeatInterval)
          heartbeatInterval = undefined
          clearTimeout(heartbeatAckTimeout)
          heartbeatAckTimeout = undefined
          pendingHeartbeatNonce = null
        }

        const disposeHeartbeat = () => {
          document.removeEventListener("visibilitychange", handleVisibilityChange)
          clearHeartbeatTimers()
          clearTimeout(replayJoinRetryTimeout)
          replayJoinRetryTimeout = undefined
        }

        const scheduleReplayJoinRetry = (room: string) => {
          if (!currentUserId || activeRoomRef.current !== room) return
          const checkpoint = peekReplayCheckpoint(currentUserId, room)
          if (checkpoint === undefined) return

          replayRejectionRef.current = { room, ...checkpoint }
          if (
            replayJoinRetryIdentity?.room !== room ||
            replayJoinRetryIdentity.sequence !== checkpoint.sequence ||
            replayJoinRetryIdentity.resumeToken !== checkpoint.resumeToken
          ) {
            clearTimeout(replayJoinRetryTimeout)
            replayJoinRetryTimeout = undefined
            replayJoinRetryIdentity = { room, ...checkpoint }
            replayJoinRetryAttempted = false
          }
          // Coalesce repeated rejection frames while the one retry is pending.
          if (replayJoinRetryTimeout !== undefined) return
          if (replayJoinRetryAttempted) {
            finishOwnedTransport(
              ws,
              REPLAY_UNAVAILABLE_CLOSE_CODE,
              true,
              REPLAY_UNAVAILABLE_CLOSE_REASON
            )
            return
          }

          replayJoinRetryTimeout = setTimeout(() => {
            replayJoinRetryTimeout = undefined
            // ownsTransport binds the retry to this socket's authenticated account epoch.
            if (
              !ownsTransport() ||
              ws.readyState !== WebSocket.OPEN ||
              activeRoomRef.current !== room
            ) {
              return
            }
            const currentCheckpoint = peekReplayCheckpoint(currentUserId, room)
            if (
              currentCheckpoint === undefined ||
              currentCheckpoint.sequence !== checkpoint.sequence ||
              currentCheckpoint.resumeToken !== checkpoint.resumeToken
            ) {
              return
            }
            replayJoinRetryAttempted = true
            try {
              sendRoomJoin(ws, room, checkpoint)
            } catch {
              /* WS closed between the ownership check and send. */
            }
          }, REPLAY_JOIN_RETRY_DELAY_MS)
        }

        const sendHeartbeat = () => {
          // Pausing and disposing clear the interval, and startHeartbeat checks
          // the pause itself, so only the live state is checked here.
          if (
            pendingHeartbeatNonce !== null ||
            !ownsTransport() ||
            ws.readyState !== WebSocket.OPEN
          ) {
            return
          }

          const nonce = createHeartbeatNonce()
          const ping: WsClientHeartbeatPing = { type: "heartbeat_ping", nonce }
          pendingHeartbeatNonce = nonce
          heartbeatAckTimeout = setTimeout(() => {
            if (!ownsTransport() || pendingHeartbeatNonce !== nonce) return
            if (document.visibilityState === "hidden") {
              heartbeatPaused = true
              clearHeartbeatTimers()
              return
            }
            finishOwnedTransport(ws, CLIENT_HEARTBEAT_CLOSE_CODE, true)
          }, CLIENT_HEARTBEAT_ACK_TIMEOUT_MS)

          try {
            ws.send(JSON.stringify(ping))
          } catch {
            finishOwnedTransport(ws, CLIENT_HEARTBEAT_CLOSE_CODE, true)
          }
        }

        const startHeartbeat = (sendImmediately: boolean) => {
          if (heartbeatPaused || !ownsTransport()) return
          if (heartbeatInterval === undefined) {
            heartbeatInterval = setInterval(sendHeartbeat, CLIENT_HEARTBEAT_INTERVAL_MS)
          }
          if (sendImmediately) sendHeartbeat()
        }

        const handleVisibilityChange = () => {
          if (document.visibilityState === "hidden") {
            heartbeatPaused = true
            clearHeartbeatTimers()
            return
          }
          if (!heartbeatPaused || !ownsTransport()) return
          heartbeatPaused = false
          startHeartbeat(true)
        }

        // Core NATS edit/delete notifications are best-effort and have no
        // replay cursor. Reconcile the active conversation and sidebar after
        // a same-account reconnect so missed frames cannot leave stale text.
        const catchUp = () => {
          const activeRoom = activeRoomRef.current
          if (activeRoom) {
            queryClient.invalidateQueries({
              queryKey: ["messages", activeRoom],
              refetchType: "active",
            })
          }
          queryClient.invalidateQueries({ queryKey: ["chats"], refetchType: "active" })
        }

        ws.onopen = () => {
          if (!ownsTransport()) return
          const isReconnect = lastConnectedAccountEpochRef.current === accountEpoch
          lastConnectedAccountEpochRef.current = accountEpoch
          // ws-hub refuses only after the upgrade, so a tab it turned away counts
          // as connected again when a ping is answered, not when a socket opens.
          const wasTurnedAway = wsStore.getTooManyTabs()
          if (!wasTurnedAway) wsStore.setConnected(true)
          socketOpenedAtRef.current = { socket: ws, openedAt: Date.now() }

          heartbeatPaused = document.visibilityState === "hidden"
          document.addEventListener("visibilitychange", handleVisibilityChange)
          heartbeatCleanupRef.current = disposeHeartbeat
          startHeartbeat(wasTurnedAway)
          // A hidden tab keeps no heartbeat, but one that was turned away needs
          // an answer to know that it is in again.
          if (wasTurnedAway && heartbeatPaused) sendHeartbeat()

          // Rejoin the active room on (re)connect. ws-hub room
          // membership is per-connection: a reconnect is a fresh Client with
          // empty Rooms, so without re-joining the browser silently receives
          // nothing after a reconnect until the next chat-select.
          if (activeRoomRef.current) {
            try {
              sendRoomJoin(ws, activeRoomRef.current)
            } catch {
              /* WS closed between open and send — the next connect re-joins */
            }
          }

          if (isReconnect && !wasTurnedAway) catchUp()

          // ws-hub also owns WebSocket control ping frames, which browsers answer
          // automatically. The application heartbeat uses a distinct typed JSON
          // command so the client can detect silent transport blackholes.
        }

        ws.onmessage = (event) => {
          if (!ownsTransport()) return
          try {
            const validated = parseWsMessage(event.data)
            if (!validated) {
              // Log invalid frames for
              // observability. Previously silent drops made attack detection difficult.
              // Console.warn → logError. Invalid WS frames are
              // security-relevant (attack detection signal); the project's
              // logger pipes through Sentry breadcrumbs for forensic trail,
              // unlike raw console.warn which is silently dropped in prod.
              logError("[ws] Invalid frame dropped", { size: (event.data as string).length })
              return
            }

            const sequencedChatId = "chat_id" in validated ? validated.chat_id : undefined
            // An event without a stream sequence cannot be older than a durable
            // checkpoint. Normalizing that absence to an explicit upper sentinel
            // keeps the comparison total and avoids a redundant undefined guard.
            const incomingSequence = validated.stream_seq ?? Number.POSITIVE_INFINITY
            if (
              sequencedChatId !== undefined &&
              incomingSequence <=
                (peekReplayCheckpoint(currentUserId, sequencedChatId)?.sequence ?? 0)
            ) {
              return
            }

            switch (validated.type) {
              case "room_admitted": {
                const attempt = admissionAttemptRef.current
                if (
                  !attempt?.sent ||
                  attempt.accepted ||
                  attempt.socket !== ws ||
                  activeRoomRef.current !== attempt.room ||
                  attempt.identity !== getSessionIdentitySnapshot() ||
                  !isCurrentBrowserSession() ||
                  attempt.room !== validated.room ||
                  attempt.nonce !== validated.nonce
                )
                  break
                attempt.accepted = true
                resyncAdmittedRoom(
                  attempt.room,
                  () => ownsTransport() && activeRoomRef.current === attempt.room
                )
                break
              }

              case "heartbeat_pong": {
                if (pendingHeartbeatNonce !== validated.nonce) break
                clearTimeout(heartbeatAckTimeout)
                heartbeatAckTimeout = undefined
                pendingHeartbeatNonce = null
                if (wsStore.getTooManyTabs()) {
                  noteRefusal(false)
                  wsStore.setConnected(true)
                  catchUp()
                }
                const openState = socketOpenedAtRef.current
                const replayStillRejected = hasReplayRejection()
                if (
                  openState?.socket === ws &&
                  Date.now() - openState.openedAt >= RECONNECT_STABLE_RESET_MS &&
                  !replayStillRejected
                ) {
                  // A matching pong proves transport liveness, not recovery of
                  // an unchanged rejected cursor. Preserve that retry budget.
                  reconnectAttemptRef.current = 0
                }
                break
              }

              case "new_message": {
                // Presence in the render cache, not the dedup memory, decides
                // whether a frame still needs reconciling: a self-authored
                // replay can arrive after its optimistic cache entry was lost,
                // while a peer's replay is dropped once seen, even after it
                // left the bounded render cache.
                const selfAuthored = validated.message.sender_id === currentUserId
                const firstDelivery = rememberLiveMessage(
                  seenMessageIdsRef.current,
                  validated.chat_id,
                  validated.message.id
                )
                const cachedMessages = queryClient.getQueryData<MessagesListResponse>([
                  "messages",
                  validated.chat_id,
                ])
                if (
                  cachedMessages?.items.some((message) => message.id === validated.message.id) ||
                  (!firstDelivery && !selfAuthored)
                )
                  break
                // This tab's own echo can beat its POST response. The send's success
                // handler adds the message; adding it here too would show it next to
                // the optimistic row until the request settles.
                if (
                  selfAuthored &&
                  isPendingSendEcho(queryClient, validated.chat_id, validated.message.content)
                ) {
                  const existing = suppressedEchoesRef.current.get(validated.chat_id)
                  const ids = existing?.owns() ? existing.ids : new Set<string>()
                  ids.add(validated.message.id)
                  suppressedEchoesRef.current.set(validated.chat_id, {
                    ids,
                    owns: captureSessionEpoch(),
                  })
                  break
                }

                // `validated.message` is the Valibot `ParsedMessage`
                // (attachments/sender validated shape-only as Record<string,unknown>);
                // the cache stores `@/api/chat` `Message` (typed Attachment[]/User).
                // `Message` is assignable to `ParsedMessage`, so the two are comparable
                // → a single `as Message` is valid (collapsed from the prior, redundant
                // `as unknown as Message` double-cast; the `unknown` hop was never needed).
                // Do NOT delete the cast — `ParsedMessage` is NOT structurally `Message`.
                const requiresHistoryRecovery = [
                  validated.message,
                  ...(cachedMessages?.items ?? []),
                ].some((message) => messageEpochMicroseconds(message.created_at) === null)
                queryClient.setQueryData<MessagesListResponse>(
                  ["messages", validated.chat_id],
                  (old) =>
                    old
                      ? appendLiveMessageToCache(old, validated.message as Message)
                      : {
                          items: [validated.message as Message],
                          has_more: false,
                          next_cursor: null,
                        }
                )
                queryClient.invalidateQueries({
                  queryKey: ["messages", validated.chat_id],
                  refetchType: requiresHistoryRecovery ? "active" : "none",
                })
                queryClient.setQueryData<ChatsListResponse>(["chats"], (old) => {
                  if (!old) return old
                  const incomingMessage = validated.message as Message
                  return {
                    ...old,
                    items: old.items.map((chat) => {
                      if (chat.id !== validated.chat_id) return chat
                      const isNewer =
                        !chat.last_message ||
                        (compareMessageOrder(incomingMessage, chat.last_message) ?? -1) > 0
                      return {
                        ...chat,
                        last_message: isNewer ? incomingMessage : chat.last_message,
                        unread_count:
                          !selfAuthored && isNewer ? chat.unread_count + 1 : chat.unread_count,
                      }
                    }),
                  }
                })
                queryClient.invalidateQueries({ queryKey: ["chats"], refetchType: "none" })
                if (!selfAuthored) {
                  notificationInvalidationRef.schedule()
                }
                break
              }

              case "typing": {
                if (validated.user_id === currentUserId) break
                // Per-chat cap replaces global 100 cap (was).
                // Global cap starved low-activity chats when many chats were active.
                const MAX_TYPING_PER_CHAT = 20
                const key = `${validated.chat_id}:${validated.user_id}`
                const currentMap = typingUsersRef.current
                const existing = currentMap.get(key)
                let chatCount = 0
                for (const k of currentMap.keys()) {
                  if (k.startsWith(`${validated.chat_id}:`)) chatCount++
                }
                // Refresh existing users even at capacity; allocate timers only for accepted entries.
                if (existing || chatCount < MAX_TYPING_PER_CHAT) {
                  if (existing) clearTimeout(existing.timeout)
                  const entry: TypingUser = {
                    userId: validated.user_id,
                    userName: validated.user_name,
                    timeout: setTimeout(() => {
                      // A queued callback from a replaced or released entry cannot expire its successor.
                      if (typingUsersRef.current.get(key) !== entry) return
                      const updated = new Map(typingUsersRef.current)
                      updated.delete(key)
                      typingUsersRef.current = updated
                      setTypingUsers(updated)
                    }, TYPING_INDICATOR_TIMEOUT_MS),
                  }
                  const updated = new Map(currentMap)
                  updated.set(key, entry)
                  typingUsersRef.current = updated
                  setTypingUsers(updated)
                }
                break
              }

              case "read": {
                // Self-echo guard. The reader receives its own read
                // frame back via the room fan-out (no per-recipient exclusion).
                // Handle it by clearing the chat's unread count (when covered by
                // read_at) and refreshing notifications, without calling
                // applyReadFrame or onRead for the reader's own cache. The
                // sender (user_id !== me) processes it to update sent receipts.
                if (validated.user_id === currentUserId) {
                  const readEpoch = validated.read_at
                    ? messageEpochMicroseconds(validated.read_at)
                    : null
                  queryClient.setQueryData<ChatsListResponse>(["chats"], (old) => {
                    if (!old) return old
                    let changed = false
                    const items = old.items.map((chat) => {
                      if (chat.id !== validated.chat_id || chat.unread_count === 0) return chat
                      if (chat.last_message) {
                        const lastEpoch = messageEpochMicroseconds(chat.last_message.created_at)
                        if (readEpoch === null || lastEpoch === null || readEpoch < lastEpoch) {
                          return chat
                        }
                      }
                      changed = true
                      return { ...chat, unread_count: 0 }
                    })
                    return changed ? { ...old, items } : old
                  })
                  notificationInvalidationRef.schedule()
                  break
                }
                // A group keeps one receipt per member instead of one chat-level read_at:
                // one member reading must not mark the others' unread messages, or the
                // viewer's own, as read. Only patch messages when the chat is known to be
                // a direct chat; unknown chats rely on onRead and query invalidation.
                if (cachedChatType(queryClient, validated.chat_id) === "dm") {
                  queryClient.setQueryData<MessagesListResponse>(
                    ["messages", validated.chat_id],
                    (old) => applyReadFrame(old, validated)
                  )
                }
                queryClient.invalidateQueries({
                  queryKey: ["messages", validated.chat_id],
                  refetchType: "none",
                })
                onReadRef.current(validated.chat_id, validated.user_id, validated.read_at)
                break
              }

              case "message_edited": {
                // No self-echo guard: the frame carries no actor. The
                // timestamp guard reconciles the author's own current echo while
                // refusing delayed edits that would roll a newer version backward.
                const existing = queryClient.getQueryData<MessagesListResponse>([
                  "messages",
                  validated.chat_id,
                ])
                const target = existing?.items.find(
                  (message) => message.id === validated.message_id
                )
                const accepted = target && isEditFrameCurrent(target, validated)
                const disposition = accepted
                  ? classifyMessengerServerEdit(
                      queryClient,
                      validated.chat_id,
                      validated.message_id,
                      validated.content
                    )
                  : { kind: "normal" as const }
                if (disposition.kind === "refresh") {
                  // A successful edit has no server timestamp in its HTTP
                  // response. A different frame may be an older delayed event;
                  // reconcile against the server rather than guessing its order.
                  void queryClient.invalidateQueries({
                    queryKey: ["messages", validated.chat_id],
                    refetchType: "active",
                  })
                  break
                }
                queryClient.setQueryData<MessagesListResponse>(
                  ["messages", validated.chat_id],
                  (old) => applyMessageEditedFrame(old, validated)
                )
                if (disposition.kind === "confirmed") {
                  confirmMessengerServerEdit(queryClient, validated.chat_id, validated.message_id)
                }
                if (accepted)
                  noteMessengerServerEdit(
                    queryClient,
                    validated.chat_id,
                    validated.message_id,
                    {
                      content: validated.content,
                      edited_at: validated.edited_at,
                    },
                    disposition.kind === "confirmed" ? disposition.before : undefined
                  )
                queryClient.invalidateQueries({
                  queryKey: ["messages", validated.chat_id],
                  refetchType: "none",
                })
                queryClient.setQueryData<ChatsListResponse>(["chats"], (old) => {
                  if (!old) return old
                  return {
                    ...old,
                    items: old.items.map((chat) => {
                      const preview = chat.last_message
                      if (
                        chat.id !== validated.chat_id ||
                        preview?.id !== validated.message_id ||
                        !isEditFrameCurrent(preview, validated)
                      ) {
                        return chat
                      }
                      return {
                        ...chat,
                        last_message: {
                          ...preview,
                          content: validated.content,
                          edited_at: validated.edited_at,
                        },
                      }
                    }),
                  }
                })
                break
              }

              case "message_deleted": {
                // Soft-delete tombstone live; idempotent, no self-echo guard.
                queryClient.setQueryData<MessagesListResponse>(
                  ["messages", validated.chat_id],
                  (old) => applyMessageDeletedFrame(old, validated)
                )
                queryClient.invalidateQueries({
                  queryKey: ["messages", validated.chat_id],
                  refetchType: "none",
                })
                queryClient.setQueryData<ChatsListResponse>(["chats"], (old) => {
                  if (!old) return old
                  return {
                    ...old,
                    items: old.items.map((chat) =>
                      chat.id === validated.chat_id &&
                      chat.last_message?.id === validated.message_id
                        ? { ...chat, last_message: undefined }
                        : chat
                    ),
                  }
                })
                // Refetching an active sidebar restores the previous latest
                // message if the deleted row was only its current preview.
                queryClient.invalidateQueries({ queryKey: ["chats"], refetchType: "active" })
                // The server removed the message's bell entries with it, so an
                // open bell must not keep showing the deleted text.
                notificationInvalidationRef.schedule()
                break
              }

              case "reaction_changed": {
                // Own frames set the actor's state idempotently; peer frames
                // remain deltas. Both update canonical data beneath projections.
                if (validated.user_id === currentUserId) {
                  const current = queryClient.getQueryData<MessagesListResponse>([
                    "messages",
                    validated.chat_id,
                  ])
                  const updated = applyOwnReactionFrame(current, validated)
                  if (updated === current) break
                  queryClient.setQueryData(["messages", validated.chat_id], updated)
                } else {
                  queryClient.setQueryData<MessagesListResponse>(
                    ["messages", validated.chat_id],
                    (old) => applyReactionChangedFrame(old, validated)
                  )
                }
                queryClient.invalidateQueries({
                  queryKey: ["messages", validated.chat_id],
                  refetchType: "none",
                })
                break
              }

              case "replay_checkpoint": {
                // Only ws-hub's explicit marker identifies a suppressed,
                // persisted legacy event. Poison and audience-excluded
                // checkpoints remain cursor-only controls.
                if (validated.refresh_required === true) {
                  replayRestRecoveryRef.schedule(validated.chat_id)
                }
                break
              }

              case "presence": {
                onPresenceUpdateRef.current(
                  validated.user_id,
                  validated.active,
                  validated.last_seen
                )
                break
              }

              case "rate_limit_exceeded": {
                admissionAttemptRef.current = null
                const resume = lastResumeJoinRef.current
                const checkpoint =
                  resume === null ? undefined : peekReplayCheckpoint(currentUserId, resume.room)
                // The generic wire response has no command ID. Conservatively
                // recover only the current resume identity, with a bounded retry;
                // response age cannot prove that an unchanged join is obsolete.
                if (
                  resume?.socket === ws &&
                  resume.room === activeRoomRef.current &&
                  checkpoint?.sequence === resume.checkpoint.sequence &&
                  checkpoint.resumeToken === resume.checkpoint.resumeToken
                ) {
                  scheduleReplayJoinRetry(resume.room)
                }
                break
              }

              case "error":
                if (
                  validated.room === undefined ||
                  validated.room === admissionAttemptRef.current?.room
                ) {
                  admissionAttemptRef.current = null
                }
                if (validated.code === "room_access_revoked" && validated.room !== undefined) {
                  // A notice, not a fault: the member left or was removed, the chat is
                  // gone, or the hub could not re-check access. Refresh the list and the
                  // bell, tell the view, and ask the server before dropping the room or
                  // its checkpoint.
                  void queryClient.invalidateQueries({ queryKey: ["chats"] })
                  void queryClient.invalidateQueries({ queryKey: ["notifications"] })
                  verifyRoomRevocation(ws, validated.room, currentUserId)
                  onRoomAccessRevokedRef.current(validated.room)
                  break
                }
                if (validated.code === "replay_join_rate_limited" && validated.room !== undefined) {
                  scheduleReplayJoinRetry(validated.room)
                } else if (
                  validated.code === "replay_unavailable" &&
                  validated.room !== undefined &&
                  validated.room === activeRoomRef.current &&
                  currentUserId &&
                  peekReplayCheckpoint(currentUserId, validated.room) !== undefined
                ) {
                  // Replay membership was rejected, so retry on a fresh socket
                  // through the existing capped backoff. The active room's
                  // saved signed cursor is left intact for the next join.
                  replayRejectionRef.current = {
                    room: validated.room,
                    ...peekReplayCheckpoint(currentUserId, validated.room)!,
                  }
                  finishOwnedTransport(
                    ws,
                    REPLAY_UNAVAILABLE_CLOSE_CODE,
                    true,
                    REPLAY_UNAVAILABLE_CLOSE_REASON
                  )
                } else if (
                  validated.code === "invalid_resume_token" &&
                  validated.room !== undefined
                ) {
                  removeReplayCheckpoint(currentUserId, validated.room)
                  if (replayRejectionRef.current?.room === validated.room) {
                    replayRejectionRef.current = null
                  }
                  void queryClient.invalidateQueries({
                    queryKey: ["messages", validated.room],
                    refetchType: "all",
                  })
                  void queryClient.invalidateQueries({
                    queryKey: ["chats"],
                    refetchType: "all",
                  })
                }
                logError("[WebSocket] Server error:", validated)
                break
            }
            // Every sequenced frame advances the durable checkpoint, including a
            // `replay_checkpoint` that terminates a permanently malformed replay
            // event, so that poison event is not requested again on reconnect.
            // A consumer callback may synchronously switch accounts while handling the frame.
            if (!ownsTransport()) return
            if (
              validated.stream_seq !== undefined &&
              validated.resume_token !== undefined &&
              sequencedChatId !== undefined
            ) {
              writeReplayCheckpoint(
                currentUserId,
                sequencedChatId,
                validated.stream_seq,
                validated.resume_token,
                activeRoomRef.current
              )
            }
          } catch (e) {
            logError("[WebSocket] Failed to parse message:", e)
          }
        }

        ws.onclose = (event) => {
          // A late close from a superseded transport must not tear down the
          // connection state or timers belonging to the newer socket.
          if (!ownsTransport()) return
          finishOwnedTransport(ws, event.code, false, event.reason)
        }

        ws.onerror = (error) => {
          if (!ownsTransport()) return
          logError("[WebSocket] Error:", error)
        }
      } catch (e) {
        logError("[WebSocket] Failed to connect:", e)
      }
    })() // end async IIFE — ticket fetch + WS connect
  }, [
    enabled,
    currentUserId,
    finishOwnedTransport,
    hasReplayRejection,
    noteRefusal,
    notificationInvalidationRef,
    replayRestRecoveryRef,
    queryClient,
    resyncAdmittedRoom,
    sendRoomJoin,
    verifyRoomRevocation,
    wsStore,
  ])

  // Only refs, the constant cleanup and the provider's store are captured.
  const disconnect = useConstant(() => () => {
    notificationInvalidationRef.cancel(true)
    cleanup()
    ticketRequestRef.current?.abort()
    ticketRequestRef.current = null
    // Invalidate ownership before close can synchronously deliver stale callbacks.
    const ws = wsRef.current
    wsRef.current = null
    ws?.close(1000)
    wsStore.setConnected(false)
    wsStore.setTooManyTabs(false)
  })

  useEffect(() => {
    connectRef.current = connect
  }, [connect])

  useEffect(() => {
    connect()

    return disconnect
  }, [enabled, connect, disconnect])

  useEffect(() => {
    if (!enabled) return
    const onOnline = () => {
      if (hasReplayRejection()) {
        const ws = wsRef.current
        if (
          ticketRequestRef.current ||
          (ws && ws.readyState !== WebSocket.CLOSED) ||
          reconnectTimeoutRef.current !== undefined
        ) {
          return
        }
        // Network flaps must spend the same finite recovery budget, not create
        // uncharged transports or duplicate an already reserved retry.
        scheduleReconnect(REPLAY_UNAVAILABLE_CLOSE_CODE)
        return
      }
      reconnectAttemptRef.current = 0
      connectRef.current()
    }
    const onOffline = () => disconnect()
    window.addEventListener("online", onOnline)
    window.addEventListener("offline", onOffline)
    return () => {
      window.removeEventListener("online", onOnline)
      window.removeEventListener("offline", onOffline)
    }
  }, [disconnect, enabled, hasReplayRejection, scheduleReconnect])

  // Typing is broadcast via REST (POST /chats/{id}/typing), NOT over the
  // WS: the frontend connects to ws-hub, whose allowedMessageTypes drops "typing" at
  // its parse boundary, so the previous wsRef.send({type:"typing"}) went nowhere. The
  // backend endpoint does participant authz + broadcast_to_chat → bridge → ws-hub
  // chat.* fan-out → the recipient's live TypingIndicator (the receive-side `case
  // "typing"` handler is unchanged). The 500ms throttle is preserved (caps the REST
  // rate, complements the server's 180/60 limiter). NO WS-open guard: delivery depends
  // on the RECIPIENT's socket (server-side), not the sender's — so it fires whenever
  // the user is typing. Fire-and-forget; typing is ephemeral, errors are swallowed.
  // A 429 is not retried: the signal would arrive after its Retry-After, when the
  // person may have stopped typing. Nothing is sent for any chat until then, and
  // the wait is not shared with any other request, so a message sent meanwhile
  // goes out at once.
  const sendTyping = useConstant(() => (chatId: string) => {
    const key = `typing:${chatId}`
    const now = Date.now()
    if (now < typingResumeAtRef.current) return
    if (now - (lastSentRef.current.get(key) ?? 0) < OUTGOING_RATE_LIMITS.typing!) return
    lastSentRef.current.set(key, now)
    const accountEpoch = accountEpochRef.current
    void chatApi.sendTyping(chatId).catch((error: unknown) => {
      // An answer that arrives after the account ended must not stop the next one.
      if (!isAxiosError(error) || error.response?.status !== 429) return
      if (accountEpochRef.current !== accountEpoch) return
      typingResumeAtRef.current = Math.max(
        typingResumeAtRef.current,
        Date.now() + getBackgroundRetryDelay(error.response.headers)
      )
    })
  })

  // Join/leave a ws-hub room (room == chat_id). A client must JOIN
  // to RECEIVE chat.{room} fan-out: ws-hub's collectRecipients returns nil for
  // an empty Rooms[room]. ws-hub authorizes the join via
  // /api/internal/chat/check-participant before adding the client. activeRoomRef
  // is set FIRST (before the OPEN check) so a chat selected before the socket
  // is open is still joined on the next ws.onopen.
  const sendJoin = useConstant(() => (roomId: string) => {
    pendingRevocationChecksRef.current.delete(roomId)
    if (activeRoomRef.current !== roomId) replayRejectionRef.current = null
    activeRoomRef.current = roomId
    const ws = openSocketForCurrentAccount()
    if (!ws) return
    try {
      // Guard TOCTOU race — WS may close between readyState check and send.
      sendRoomJoin(ws, roomId)
    } catch {
      /* WS closed between readyState check and send — onopen re-joins activeRoomRef */
    }
  })

  const sendLeave = useConstant(() => (roomId: string) => {
    if (activeRoomRef.current === roomId) {
      admissionAttemptRef.current = null
      activeRoomRef.current = null
      replayRejectionRef.current = null
    }
    const ws = openSocketForCurrentAccount()
    if (!ws) return
    try {
      ws.send(JSON.stringify({ type: "leave", room: roomId }))
    } catch {
      /* WS closed — ws-hub strips room membership on disconnect anyway */
    }
  })

  const getTypingUsersForChat = useCallback(
    (chatId: string) => {
      const users: { userId: string; userName: string }[] = []
      typingUsers.forEach((value, key) => {
        if (key.startsWith(`${chatId}:`)) {
          users.push({ userId: value.userId, userName: value.userName })
        }
      })
      return users
    },
    [typingUsers]
  )

  return {
    isConnected,
    tooManyTabs,
    sendTyping,
    sendJoin,
    sendLeave,
    getTypingUsersForChat,
  }
}
