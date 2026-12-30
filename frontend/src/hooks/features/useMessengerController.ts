import { SEND_MESSAGE_MUTATION_KEY } from "@/hooks/sendMessageMutationKey"
import {
  startTransition,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useOptimistic,
  useRef,
  useSyncExternalStore,
} from "react"
import { useNavigate, useParams } from "@tanstack/react-router"
import {
  useQuery,
  useMutation,
  useQueryClient,
  hashKey,
  subscribeToSnapshot,
  type QueryClient,
} from "@tanstack/react-query"
import { isAxiosError } from "axios"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { CSRF_REJECTED_HEADER } from "@/constants/serviceWorkerMessages"
import { extractApiError } from "@/utils/error"
import { presets } from "@/utils/date"
import { formatCampusDate, getCampusDateKey, getCampusRelativeDay } from "@/utils/campusTimezone"
import { compareMessageOrder, messageEpochMicroseconds } from "@/utils/messageOrder"
import { useAuth } from "@/contexts/AuthContext"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { useMessenger } from "@/contexts/MessengerContext"
import {
  chatApi,
  type Chat,
  type ChatsListResponse,
  type Message as ApiMessage,
  type MessagesListResponse,
} from "@/api/chat"
// Extracted queryOptions factories close
// (concern #1: query gate inconsistency). See api/hooks/messenger.ts
// header docblock for the full rationale.
import {
  CHAT_LIST_PAGE_SIZE,
  chatQueryOptions,
  deniesChatAccess,
  chatsQueryKey,
  chatsQueryOptions,
  fetchLoadedChats,
  messagesQueryOptions,
} from "@/api/hooks/messenger"
import type { ChatParticipant, UserPublicOut } from "@/api/generated"
import { chatDisplayInfo } from "@/components/messenger/chatDisplay"
import type { Message as UiMessage, Contact } from "@/components/messenger"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { NOTIFICATIONS_QUERY_KEY } from "@/hooks/useNotifications"
import {
  chatBeingRead,
  onChatReadRequested,
  publishReadingChat,
  reportMarkReadFailed,
  reportMarkReadSucceeded,
  useTabVisible,
} from "@/hooks/chatReading"
import { removeReplayCheckpoint } from "@/hooks/chatReplayCheckpoints"
import { useUnreadDivider } from "@/hooks/features/useUnreadDivider"
import { onRoomRevocation } from "@/hooks/roomRevocation"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { useAccountContentKey } from "@/hooks/useAccountContentKey"
import {
  beginMessengerOperation,
  beginMessengerEditRefresh,
  finishClearRefresh,
  finishMessengerOperation,
  finishMessengerEditRefresh,
  getClearRefresh,
  projectMessengerMessages,
  runMessengerOperation,
  useProjectedMessengerChats,
  useProjectedMessengerMessages,
} from "@/hooks/messengerProjection"

const OPERATION_RECEIPT = Symbol("messenger operation")
type ReceiptCarrier = { [OPERATION_RECEIPT]?: object }

/** The display name the server gives an erased account. */
const ERASED_ACCOUNT_NAME = "Deleted User"

/**
 * Whether the group goes when this member leaves, judged as the server does: an
 * erased account keeps its place on the roster but is not a member any more.
 */
function isLastMember(participants: readonly ChatParticipant[], userId: string): boolean {
  return participants.every(
    (p) => p.id === userId || (p.is_active === false && p.full_name === ERASED_ACCOUNT_NAME)
  )
}

// dayjs.extend(utc) removed in favor of native Intl utility

// Message times and day dividers use the campus display zone, like the rest of
// the app, so a message and a news item from the same instant show the same day.
const formatMessageTime = (dateString: string, timeZone: string | null) => {
  if (!dateString) return ""
  return formatCampusDate(dateString, presets.chatTime, "en-US", timeZone)
}

// Group consecutive messages from the same sender within this
// window (ms) under one avatar (Telegram-style). A larger gap, a different
// sender, or a new calendar day starts a fresh group.
const GROUP_GAP_MS = 5 * 60 * 1000

const compareMessages = (left: ApiMessage, right: ApiMessage): number =>
  compareMessageOrder(left, right) ?? left.id.localeCompare(right.id)

const pickNewerTimestamp = (
  liveValue: string | null | undefined,
  fetchedValue: string | null | undefined
): string | null | undefined => {
  if (!liveValue) return fetchedValue
  if (!fetchedValue) return liveValue
  const liveTime = messageEpochMicroseconds(liveValue)
  const fetchedTime = messageEpochMicroseconds(fetchedValue)
  if (liveTime === null) return fetchedTime !== null ? fetchedValue : liveValue
  if (fetchedTime === null) return liveValue
  return fetchedTime > liveTime ? fetchedValue : liveValue
}

const mergeReplyTo = (
  liveReply: ApiMessage["reply_to"],
  fetchedReply: ApiMessage["reply_to"],
  preserveLiveReply: boolean
): ApiMessage["reply_to"] => {
  const keepsLive =
    fetchedReply === undefined ||
    Boolean(liveReply?.deleted_at) ||
    (preserveLiveReply && !fetchedReply?.deleted_at)
  const reply = keepsLive ? liveReply : fetchedReply
  // A deleted quote stays empty, whichever copy reported the deletion.
  const deletedAt = liveReply?.deleted_at ?? fetchedReply?.deleted_at
  return reply && deletedAt ? { ...reply, content: "", deleted_at: deletedAt } : reply
}

const mergeMessageVersions = (
  live: ApiMessage,
  fetched: ApiMessage,
  preserveLiveReply: boolean
): ApiMessage => {
  const readAt = pickNewerTimestamp(live.read_at, fetched.read_at)
  const sender = live.sender ?? fetched.sender
  const replyTo = mergeReplyTo(live.reply_to, fetched.reply_to, preserveLiveReply)
  const merged: ApiMessage = {
    ...fetched,
    ...live,
    read_status: live.read_status || fetched.read_status,
    ...(readAt !== undefined ? { read_at: readAt } : {}),
    ...(sender !== undefined ? { sender } : {}),
    ...(replyTo !== undefined ? { reply_to: replyTo } : {}),
  }
  const deletedAt = live.deleted_at ?? fetched.deleted_at
  if (deletedAt) {
    // Deletion is terminal, even if a stale REST/cache snapshot still contains
    // the old text or attachments.
    return { ...merged, deleted_at: deletedAt, content: "", attachments: [] }
  }

  const liveEditTime = live.edited_at ? messageEpochMicroseconds(live.edited_at) : null
  const fetchedEditTime = fetched.edited_at ? messageEpochMicroseconds(fetched.edited_at) : null
  const fetchedHasNewerEdit =
    fetchedEditTime !== null && (liveEditTime === null || fetchedEditTime > liveEditTime)

  return fetchedHasNewerEdit
    ? { ...merged, content: fetched.content, edited_at: fetched.edited_at }
    : merged
}

const mergeOlderMessagePage = (
  current: MessagesListResponse | undefined,
  olderPage: MessagesListResponse
): MessagesListResponse => {
  const byId = new Map<string, ApiMessage>()
  olderPage.items.forEach((message) => byId.set(message.id, message))
  // The live cache wins at an overlapping cursor boundary: it may already
  // contain a newer edit/delete/read or WebSocket update than the REST page.
  current?.items.forEach((message) => {
    const fetched = byId.get(message.id)
    byId.set(message.id, fetched ? mergeMessageVersions(message, fetched, false) : message)
  })
  const items = [...byId.values()].sort(compareMessages)
  return {
    items,
    has_more: olderPage.has_more,
    next_cursor: olderPage.next_cursor,
  }
}

const isNewerThanFetched = (
  message: ApiMessage,
  fetchedNewest: ApiMessage | undefined
): boolean => {
  if (!fetchedNewest) return true
  const order = compareMessageOrder(message, fetchedNewest)
  return order !== null && order > 0
}

const mergeHydratedMessagePage = (
  current: MessagesListResponse | undefined,
  fetched: MessagesListResponse,
  atRequestStart: MessagesListResponse | undefined,
  cleared: boolean,
  authoritativeEdits: Set<string>
): MessagesListResponse => {
  const byId = new Map<string, ApiMessage>()
  fetched.items.forEach((message) => byId.set(message.id, message))
  const fetchedIds = new Set(fetched.items.map((message) => message.id))
  const beforeById = new Map<string, ApiMessage>()
  atRequestStart?.items.forEach((item) => beforeById.set(item.id, item))
  const fetchedOrdered = [...fetched.items].sort(compareMessages)
  const fetchedOldest = fetchedOrdered[0]
  const fetchedNewest = fetchedOrdered.at(-1)
  // The cache joins the server page only if, at request start, it reached back to that
  // page's oldest message. A live frame at the newest end proves no such thing.
  const sharesHistory =
    !cleared &&
    current !== undefined &&
    fetchedOldest !== undefined &&
    atRequestStart !== undefined &&
    atRequestStart.items.some((message) => message.id === fetchedOldest.id)
  // has_more=false: the server holds nothing older, so older cached rows are gone.
  const pagesOverlap = sharesHistory && fetched.has_more
  // The cache is sampled only after this request resolves, so it may contain a
  // newer WebSocket edit/delete/read/reaction than the REST snapshot. Retain
  // server-absent cached messages only when pages overlap, or when they are
  // newer than the server page and either arrived after the request started or
  // belong to a cache that shares history with the server page.
  current?.items.forEach((message) => {
    const server = byId.get(message.id)
    const before = beforeById.get(message.id)
    if (!server) {
      const mayBeCurrent = before === undefined || sharesHistory
      if (pagesOverlap || (mayBeCurrent && isNewerThanFetched(message, fetchedNewest))) {
        byId.set(message.id, message)
      }
      return
    }
    let merged = mergeMessageVersions(
      message,
      server,
      Boolean(before && before.reply_to !== message.reply_to)
    )
    if (authoritativeEdits.has(message.id) && !message.deleted_at) {
      merged = { ...merged, content: server.content, edited_at: server.edited_at }
    }
    // A fresh aggregate repairs missed or duplicated deltas. If a live frame
    // changed reactions during the request, retain that later transport state.
    byId.set(
      message.id,
      before && before.reactions === message.reactions
        ? { ...merged, reactions: server.reactions }
        : merged
    )
  })
  const items = [...byId.values()].sort(compareMessages)
  const preservesOlderFrontier = pagesOverlap && !fetchedIds.has(items[0]!.id)
  return {
    ...fetched,
    items,
    has_more: preservesOlderFrontier ? current!.has_more : fetched.has_more,
    next_cursor: preservesOlderFrontier ? current!.next_cursor : fetched.next_cursor,
  }
}

const latestPeerMessageId = (
  messages: readonly ApiMessage[],
  currentUserId: string | undefined
): string | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.sender_id !== currentUserId) return message.id
  }
  return null
}

const NO_CONFIRMED_SENDS: ReadonlySet<string> = new Set()

type PendingOptimisticMessage = {
  chatId: string
  message: UiMessage
}

const NO_PENDING_SENDS: readonly PendingOptimisticMessage[] = []

type SendPayloadIdentity = {
  owner: number
  chatId: string
  content: string
  replyToMessageId: string | null
  files: readonly File[]
}

type RetryableSendAttempt = {
  identity: SendPayloadIdentity
  idempotencyKey: string
}

type ScopedReplyTarget = {
  owner: number
  chatId: string
  id: string
  senderName: string | null
  isMe: boolean
  text: string
}

const hasSameSendPayload = (left: SendPayloadIdentity, right: SendPayloadIdentity): boolean =>
  left.owner === right.owner &&
  left.chatId === right.chatId &&
  left.content === right.content &&
  left.replyToMessageId === right.replyToMessageId &&
  left.files.length === right.files.length &&
  left.files.every((file, index) => {
    // File bytes and metadata are immutable, so ordered object identity is the
    // exact attachment payload identity.
    return file === right.files[index]
  })

// The server's own words for a refusal, where they are written for a person: the
// sentence of a 4xx, already in the reader's language. Field lists, proxy pages,
// server faults and refusals named by a machine code are not; a 401 ends the
// session, which says so itself.
const serverRefusalReason = (error: unknown): string | null => {
  if (!isAxiosError(error) || error.response?.headers?.[CSRF_REJECTED_HEADER]) return null
  const status = error.response?.status ?? 0
  const data = error.response?.data as { detail?: unknown; code?: unknown } | undefined
  if (status < 400 || status >= 500 || status === 401 || data?.code !== undefined) return null
  return typeof data?.detail === "string" ? data.detail : null
}

// The user-facing reason an action on a chat failed: the limit, else what the
// server said, else the action's own copy.
const describeChatActionFailure = (error: unknown, t: TFunction, fallback: string): string =>
  extractApiError(error).status === 429
    ? t("auth:messages.rateLimited")
    : serverRefusalReason(error) || fallback

// The newest read time per member. The list never carries persisted receipts and
// live frames only add the readers seen since the page opened, so the chat's own
// detail and the list entry each hold part of the picture.
const mergeReadReceipts = (
  first: Chat["read_receipts"],
  second: Chat["read_receipts"]
): NonNullable<Chat["read_receipts"]> => {
  const latest = new Map<string, string>()
  for (const receipt of [...(first ?? []), ...(second ?? [])]) {
    const known = latest.get(receipt.user_id)
    if (known === undefined) {
      latest.set(receipt.user_id, receipt.last_read_at)
      continue
    }
    const knownEpoch = messageEpochMicroseconds(known)
    const incomingEpoch = messageEpochMicroseconds(receipt.last_read_at)
    const replacesExisting =
      knownEpoch !== null
        ? incomingEpoch !== null && incomingEpoch > knownEpoch
        : incomingEpoch !== null || receipt.last_read_at !== known
    if (replacesExisting) {
      latest.set(receipt.user_id, receipt.last_read_at)
    }
  }
  return [...latest].map(([user_id, last_read_at]) => ({ user_id, last_read_at }))
}

const CHATS_QUERY_HASH = hashKey(chatsQueryKey)

function useChatsSettlementCount(queryClient: QueryClient): number {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeToSnapshot(
        (listener) =>
          queryClient.getQueryCache().subscribe((event) => {
            if (event.type === "updated" && event.query.queryHash === CHATS_QUERY_HASH) {
              listener()
            }
          }),
        onStoreChange
      ),
    [queryClient]
  )
  const getSnapshot = useCallback(() => {
    const state = queryClient.getQueryState(chatsQueryKey)
    return state ? state.dataUpdateCount + state.errorUpdateCount : 0
  }, [queryClient])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

interface ScopedChatUiState {
  chatId: string | null
  showSearchInChat: boolean
  searchQuery: string
  showChatMenu: boolean
  forwardSourceMessageId: string | null
  showGroupInfo: boolean
}

const EMPTY_CHAT_UI: Omit<ScopedChatUiState, "chatId"> = {
  showSearchInChat: false,
  searchQuery: "",
  showChatMenu: false,
  forwardSourceMessageId: null,
  showGroupInfo: false,
}

type ConfirmDialogState = {
  open: boolean
  title: string
  message: string
  variant: "danger" | "warning" | "default"
  confirmText?: string
  cancelText?: string
  onConfirm: () => void
}

export const useMessengerController = () => {
  const { t, i18n } = useTranslation(["messenger", "common"])
  const { user } = useAuth()
  const displayTimeZone = useCampusDisplayTimezone()
  const accountId = user?.id ?? null
  const [sessionEpoch, sessionGeneration, currentBrowserSession] = useSessionIdentity()
  const sessionIsCurrent = currentBrowserSession === true
  // Names the person at the keyboard. The account id is a placeholder until
  // GET /users/me answers, so it cannot say whose unsent work this is.
  const composeOwner = useAccountContentKey()
  // `as` cast removed; TanStack v1 `useParams({ strict: false })`
  // returns the union of all route params, so destructured `chatId` is
  // `string | undefined` natively. Matches NewsDetail.tsx + EventDetail.tsx +
  // ResetPassword.tsx codebase convention (4 callsites; all use strict:false).
  const { chatId } = useParams({ strict: false })
  const routeChatId = chatId ?? null
  const [departedChatId, setDepartedChatId] = useState<string | null>(null)
  useEffect(() => {
    setDepartedChatId(null)
  }, [routeChatId, accountId])
  const selectedChatId = routeChatId !== null && routeChatId === departedChatId ? null : routeChatId
  const selectedChatIdRef = useRef(selectedChatId)
  useIsomorphicLayoutEffect(() => {
    selectedChatIdRef.current = selectedChatId
    return () => {
      selectedChatIdRef.current = null
    }
  }, [selectedChatId])
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { presenceMap, sendJoin, sendLeave, isConnected } = useMessenger()

  // UI State
  const [isNewChatModalOpen, setIsNewChatModalOpen] = useState(false)
  const [chatUi, setChatUi] = useState<ScopedChatUiState | null>(null)
  const activeChatUi =
    selectedChatId !== null && chatUi?.chatId === selectedChatId ? chatUi : EMPTY_CHAT_UI
  const { showSearchInChat, searchQuery, showChatMenu, forwardSourceMessageId, showGroupInfo } =
    activeChatUi

  const updateChatUi = useCallback(
    (patch: Partial<Omit<ScopedChatUiState, "chatId">>) => {
      setChatUi((current) => ({
        ...(current?.chatId === selectedChatId ? current : EMPTY_CHAT_UI),
        chatId: selectedChatId,
        ...patch,
      }))
    },
    [selectedChatId]
  )

  useEffect(() => {
    setChatUi((current) => (current && current.chatId !== selectedChatId ? null : current))
  }, [selectedChatId])

  const setShowSearchInChat = useCallback(
    (show: boolean) => updateChatUi({ showSearchInChat: show }),
    [updateChatUi]
  )
  const setSearchQuery = useCallback(
    (query: string) => updateChatUi({ searchQuery: query }),
    [updateChatUi]
  )
  const setShowChatMenu = useCallback(
    (show: boolean) => updateChatUi({ showChatMenu: show }),
    [updateChatUi]
  )
  const setShowGroupInfo = useCallback(
    (show: boolean) => updateChatUi({ showGroupInfo: show }),
    [updateChatUi]
  )
  // The last refused action that no dialog reports: clear, delete, edit, react.
  const [actionFailure, setActionFailure] = useState<{
    accountId: string | null
    chatId: string
    error: unknown
  } | null>(null)
  // Inline-edit state: which message is being edited + its draft. The draft
  // belongs to the account and chat it was typed in and is shown only there.
  const [editDraft, setEditDraft] = useState<{
    accountId: string | null
    chatId: string | null
    messageId: string
    content: string
  } | null>(null)
  const ownEdit =
    editDraft?.accountId === accountId && editDraft.chatId === selectedChatId ? editDraft : null
  const editingMessageId = ownEdit?.messageId ?? null
  const editingMessageContent = ownEdit?.content ?? ""
  const setEditingMessageContent = useCallback((content: string) => {
    setEditDraft((draft) => draft && { ...draft, content })
  }, [])
  const editAttemptGenerationRef = useRef(0)

  useIsomorphicLayoutEffect(() => {
    // Scope transitions, including A-to-B-to-A, retire pending draft recovery.
    editAttemptGenerationRef.current += 1
  }, [accountId, selectedChatId])

  useIsomorphicLayoutEffect(() => {
    if (!sessionIsCurrent) editAttemptGenerationRef.current += 1
  }, [sessionIsCurrent])

  // Reply/quote compose state. Set by handleStartReply when the user
  // taps "reply" on a bubble; the MessageInput chip renders it; the send handler
  // threads reply_to_message_id + builds the optimistic message's replyTo;
  // cleared on confirmed send success + on cancel, and scoped to the current
  // person and chat. `isMe` is the ORIGINAL (quoted) message's isMe
  // copied into the optimistic replyTo so the "You" vs name label resolves
  // identically to a server-fetched reply.
  const [replyingToState, setReplyingToState] = useState<ScopedReplyTarget | null>(null)
  const replyingTo =
    replyingToState?.owner === composeOwner && replyingToState.chatId === selectedChatId
      ? {
          id: replyingToState.id,
          senderName: replyingToState.senderName,
          isMe: replyingToState.isMe,
          text: replyingToState.text,
        }
      : null
  const retryableSendAttemptRef = useRef<RetryableSendAttempt | null>(null)

  useEffect(() => {
    // A retry key belongs to the person and the chat. Clearing on every change
    // of either also prevents an A-to-B-to-A switch from reviving an earlier
    // attempt that happens to have the same payload again. Confirming who the
    // person is changes neither, so a lost send is repeated under its own key.
    retryableSendAttemptRef.current = null
    setReplyingToState((current) =>
      current && (current.owner !== composeOwner || current.chatId !== selectedChatId)
        ? null
        : current
    )
  }, [composeOwner, selectedChatId])

  // Profile State
  const [profileUser, setProfileUser] = useState<UserPublicOut | null>(null)

  // Dialog State
  const [confirmDialogState, setConfirmDialogState] = useState<{
    chatId: string | null
    dialog: ConfirmDialogState
  } | null>(null)
  const confirmDialog =
    selectedChatId !== null && confirmDialogState?.chatId === selectedChatId
      ? confirmDialogState.dialog
      : null
  const setConfirmDialog = useCallback(
    (next: ConfirmDialogState | null) => {
      setConfirmDialogState(next ? { chatId: selectedChatId, dialog: next } : null)
    },
    [selectedChatId]
  )
  useEffect(() => {
    setConfirmDialogState(null)
  }, [selectedChatId])

  // Track Blob URLs created by optimistic message attachments
  // so they can be revoked on cleanup (component unmount) AND on mutation
  // success (when the optimistic message is replaced by the server-returned
  // message with real URLs). Previously `URL.createObjectURL(f)` in handleSendMessage
  // was called per attached file but never revoked, leaking memory across
  // long messenger sessions (each attached image = ~10-100 KB in the URL
  // table, accumulating until tab close).
  const blobUrlsRef = useRef<Set<string>>(new Set())
  const olderHistoryRequestRef = useRef<Promise<void> | null>(null)
  const olderHistoryAbortRef = useRef<AbortController | null>(null)
  const [isLoadingOlderMessages, setIsLoadingOlderMessages] = useState(false)
  const [olderMessagesError, setOlderMessagesError] = useState(false)
  const chatPageRequestRef = useRef<Promise<void> | null>(null)
  const chatPageAbortRef = useRef<AbortController | null>(null)
  const chatPageGenerationRef = useRef(0)
  const [isLoadingMoreChats, setIsLoadingMoreChats] = useState(false)
  const [moreChatsError, setMoreChatsError] = useState(false)

  useIsomorphicLayoutEffect(() => {
    chatPageGenerationRef.current += 1
    chatPageAbortRef.current?.abort()
    chatPageAbortRef.current = null
    chatPageRequestRef.current = null
    setIsLoadingMoreChats(false)
    setMoreChatsError(false)
    return () => {
      chatPageGenerationRef.current += 1
      chatPageAbortRef.current?.abort()
      chatPageAbortRef.current = null
      chatPageRequestRef.current = null
    }
  }, [accountId, sessionEpoch, sessionGeneration, sessionIsCurrent])

  useEffect(() => {
    // Snapshot the ref to a local variable so the cleanup closure references
    // the SAME Set instance even if React's StrictMode double-invokes (or if
    // the ref is reassigned in a future refactor). Per react-hooks/exhaustive-deps
    // ESLint rule recommendation.
    const blobUrls = blobUrlsRef.current
    return () => {
      // Revoke all outstanding Blob URLs on unmount to release native resources.
      blobUrls.forEach((url) => URL.revokeObjectURL(url))
      blobUrls.clear()
    }
  }, [])

  useIsomorphicLayoutEffect(() => {
    olderHistoryAbortRef.current?.abort()
    olderHistoryAbortRef.current = null
    olderHistoryRequestRef.current = null
    setIsLoadingOlderMessages(false)
    setOlderMessagesError(false)
    return () => {
      olderHistoryAbortRef.current?.abort()
      olderHistoryAbortRef.current = null
      olderHistoryRequestRef.current = null
    }
  }, [selectedChatId, accountId, sessionEpoch, sessionGeneration, sessionIsCurrent])

  // --- Queries ---

  // Chat list useQuery spreads chatsQueryOptions() factory +
  // adds `enabled: !!user` gate. concern #1 (query gate
  // inconsistency): previous this fired without the `enabled: isAuth` gate
  // that MessengerContext.tsx:66-70 already had. Cache identity preserved
  // via chatsQueryKey = ["chats"] (unchanged tuple shape).
  // additionally surface `isError` + `refetch` so
  // ContactList can render a fetch-failure error state with retry button.
  // Previously fetch failures resulted in the empty-state "No conversations
  // yet" branch flashing wrongly — the user had no way to distinguish
  // "no chats" from "network error". Only a list that never arrived is an error:
  // a failed reread keeps the one on screen.
  const messageQueryOptions = messagesQueryOptions(selectedChatId)
  const chatsSettlementCount = useChatsSettlementCount(queryClient)
  const {
    data: canonicalChats,
    isLoading: chatsLoading,
    isFetching: chatsFetching,
    isLoadingError: chatsError,
    refetch: refetchChats,
  } = useQuery({
    ...chatsQueryOptions(queryClient),
    enabled: !!user,
    // The socket joins rooms only here, so messages that arrived elsewhere are absent
    // from a cached or restored list. Unread counts must come from the server on entry.
    refetchOnMount: "always",
  })
  const chatsData = useProjectedMessengerChats(canonicalChats, accountId)
  const chats = useMemo(() => chatsData?.items ?? [], [chatsData?.items])

  const handleLoadMoreChats = useCallback((): Promise<void> => {
    if (chatPageRequestRef.current) return chatPageRequestRef.current
    const cache = queryClient.getQueryCache()
    const query = cache.find({ queryKey: chatsQueryKey, exact: true })
    const before = queryClient.getQueryData<ChatsListResponse>(chatsQueryKey)
    const cursor = before?.next_cursor
    if (
      !accountId ||
      !sessionIsCurrent ||
      !query ||
      query.state.fetchStatus !== "idle" ||
      !before?.has_more ||
      !cursor
    )
      return Promise.resolve()

    const generation = chatPageGenerationRef.current
    const updateCount = query.state.dataUpdateCount
    const ownsSession = captureSessionEpoch()
    const abortController = new AbortController()
    chatPageAbortRef.current = abortController
    setIsLoadingMoreChats(true)
    setMoreChatsError(false)
    const ownsRequest = () =>
      !abortController.signal.aborted &&
      chatPageGenerationRef.current === generation &&
      ownsSession() &&
      cache.find({ queryKey: chatsQueryKey, exact: true }) === query
    const detach = cache.subscribe((event) => {
      if (event.query === query && event.type === "removed") abortController.abort()
    })
    // This controller is the active request whenever its abort listener can
    // run: both refs are cleared together, and only after this listener fires
    // (or the request settles and detaches it) can a later request replace them.
    const retire = () => {
      detach()
      chatPageAbortRef.current = null
      chatPageRequestRef.current = null
      if (chatPageGenerationRef.current === generation) {
        setIsLoadingMoreChats(false)
        setMoreChatsError(false)
      }
    }
    abortController.signal.addEventListener("abort", retire, { once: true })

    const request = Promise.resolve()
      .then(() =>
        !ownsRequest()
          ? undefined
          : chatApi.getChats(cursor, CHAT_LIST_PAGE_SIZE, abortController.signal)
      )
      .then((page) => {
        if (!page || !ownsRequest()) return
        // Refetches and canonical live writes own their newer cache version.
        // Do not append an older cursor response across that boundary.
        if (
          query.state.fetchStatus !== "idle" ||
          query.state.dataUpdateCount !== updateCount ||
          queryClient.getQueryData(chatsQueryKey) !== before
        )
          throw new Error("The chat list changed during pagination")
        if (page.has_more && (!page.next_cursor || page.next_cursor === cursor))
          throw new Error("Chat list cursor did not advance")
        const known = new Set(before.items.map(({ id }) => id))
        const added = page.items.filter(({ id }) => {
          if (known.has(id)) return false
          known.add(id)
          return true
        })
        if (page.has_more && added.length === 0)
          throw new Error("Chat list cursor returned no new conversations")
        queryClient.setQueryData<ChatsListResponse>(chatsQueryKey, {
          ...page,
          items: [...before.items, ...added],
        })
      })
      .catch(() => {
        if (ownsRequest()) setMoreChatsError(true)
      })
      .finally(() => {
        detach()
        abortController.signal.removeEventListener("abort", retire)
        // A generation bump always clears the request ref in the same synchronous
        // turn, so a request still owning the ref has the generation it started with.
        if (chatPageRequestRef.current === request) {
          chatPageRequestRef.current = null
          chatPageAbortRef.current = null
          setIsLoadingMoreChats(false)
        }
      })
    chatPageRequestRef.current = request
    return request
  }, [accountId, queryClient, sessionIsCurrent])

  // Single-chat fallback useQuery (fires when chat is NOT in
  // the cached list yet, e.g. direct URL navigation). Spreads chatQueryOptions
  // factory + preserves previous `enabled` gate (chatId present AND not already
  // in list) + `retry: false` override (chat-not-found should surface quickly
  // without exponential backoff, matching the previous behaviour).
  const listedChat = (canonicalChats?.items ?? []).find((c) => c.id === selectedChatId)
  const selectedChatListed = listedChat !== undefined
  // The list omits a group's persisted read receipts, which only its detail has,
  // so a listed group loads the detail as well.
  const detailNeeded = !selectedChatListed || listedChat.chat_type === "group"
  const {
    data: singleChatData,
    isFetching: singleChatFetching,
    isError: singleChatError,
    refetch: refetchSingleChat,
  } = useQuery({
    ...chatQueryOptions(selectedChatId ?? undefined, (deniedChatId) => {
      // The server denied the chat: its restored history must not stay readable either.
      queryClient.setQueryData<MessagesListResponse>(["messages", deniedChatId], {
        items: [],
        has_more: false,
        next_cursor: null,
      })
    }),
    enabled: !!selectedChatId && detailNeeded,
    retry: false,
    // Always revalidate on mount: a missing chat may have been revoked, and a
    // listed group may carry stale metadata or read receipts from disk cache.
    staleTime: 0,
  })
  const singleChatPage = useMemo(
    () =>
      singleChatData ? { items: [singleChatData], has_more: false, next_cursor: null } : undefined,
    [singleChatData]
  )
  const projectedSingleChat = useProjectedMessengerChats(singleChatPage, accountId)?.items[0]

  // Messages useQuery spreads messagesQueryOptions factory.
  // Previously `enabled: !!selectedChatId` gate preserved (no other changes).
  // additionally surface `isError` + `refetch` for
  // ChatWindow fetch-failure error state. Same rationale as chats (above).
  const {
    data: canonicalMessages,
    isLoading: messagesLoading,
    isFetching: messagesFetching,
    isError: messagesError,
    refetch: refetchMessages,
  } = useQuery({
    ...messageQueryOptions,
    queryFn: async (context) => {
      const atRequestStart = queryClient.getQueryData<MessagesListResponse>(
        messageQueryOptions.queryKey
      )
      const clearRefresh = selectedChatId ? getClearRefresh(queryClient, selectedChatId) : undefined
      const editRefresh = selectedChatId
        ? beginMessengerEditRefresh(queryClient, selectedChatId)
        : new Map<string, object>()
      let fetched: MessagesListResponse
      try {
        fetched = await messageQueryOptions.queryFn(context)
      } catch (error) {
        // A removed member must not keep reading the persisted history.
        if (deniesChatAccess(error)) return { items: [], has_more: false, next_cursor: null }
        throw error
      }
      const liveCache = queryClient.getQueryData<MessagesListResponse>(messageQueryOptions.queryKey)
      const refreshed =
        selectedChatId && !context.signal.aborted
          ? finishClearRefresh(queryClient, selectedChatId, clearRefresh, fetched)
          : { fetched, cleared: false }
      const authoritativeEdits =
        selectedChatId && !context.signal.aborted
          ? finishMessengerEditRefresh(
              queryClient,
              selectedChatId,
              editRefresh,
              refreshed.fetched,
              atRequestStart,
              liveCache
            )
          : new Set<string>()
      return mergeHydratedMessagePage(
        liveCache,
        refreshed.fetched,
        atRequestStart,
        refreshed.cleared,
        authoritativeEdits
      )
    },
    enabled: !!selectedChatId,
  })
  const messagesData = useProjectedMessengerMessages(canonicalMessages, accountId, selectedChatId)
  const messages = useMemo(() => messagesData?.items ?? [], [messagesData?.items])

  const handleLoadOlderMessages = useCallback((): Promise<void> => {
    const inFlight = olderHistoryRequestRef.current
    if (inFlight) return inFlight
    const cursor = messagesData?.next_cursor
    if (!accountId || !sessionIsCurrent || !selectedChatId || !messagesData?.has_more || !cursor) {
      return Promise.resolve()
    }

    const requestedChatId = selectedChatId
    const ownsSession = captureSessionEpoch()
    const abortController = new AbortController()
    olderHistoryAbortRef.current = abortController
    setIsLoadingOlderMessages(true)
    setOlderMessagesError(false)

    const request = chatApi
      .getMessages(requestedChatId, cursor, 50, abortController.signal)
      .then((olderPage) => {
        if (abortController.signal.aborted || !ownsSession()) return
        queryClient.setQueryData<MessagesListResponse>(["messages", requestedChatId], (current) =>
          mergeOlderMessagePage(current, olderPage)
        )
      })
      .catch(() => {
        if (!abortController.signal.aborted && ownsSession()) setOlderMessagesError(true)
      })
      .finally(() => {
        if (olderHistoryRequestRef.current === request) {
          olderHistoryRequestRef.current = null
          olderHistoryAbortRef.current = null
          if (!abortController.signal.aborted) setIsLoadingOlderMessages(false)
        }
      })
    olderHistoryRequestRef.current = request
    return request
  }, [
    accountId,
    messagesData?.has_more,
    messagesData?.next_cursor,
    queryClient,
    selectedChatId,
    sessionIsCurrent,
  ])

  // --- Computed ---

  const activeChat = useMemo(() => {
    if (!selectedChatId || singleChatData === null) return null
    const inList = chats.find((c) => c.id === selectedChatId)
    const detail =
      projectedSingleChat && projectedSingleChat.id === selectedChatId ? projectedSingleChat : null
    if (inList) {
      if (inList.chat_type !== "group" || !detail) return inList
      // A tie keeps the list: a change of the roster does not move updated_at, and the
      // age of a cached answer says nothing about the age of what it holds.
      const detailUpdatedAt = messageEpochMicroseconds(detail.updated_at ?? "")
      const inListUpdatedAt = messageEpochMicroseconds(inList.updated_at ?? "")
      const preferDetailMetadata =
        detailUpdatedAt !== null && inListUpdatedAt !== null && detailUpdatedAt > inListUpdatedAt
      const readReceipts = mergeReadReceipts(inList.read_receipts, detail.read_receipts)
      if (preferDetailMetadata) {
        return {
          ...inList,
          ...detail,
          unread_count: inList.unread_count,
          last_message: inList.last_message,
          presence: inList.presence ?? detail.presence,
          read_receipts: readReceipts,
        }
      }
      return {
        ...inList,
        presence: inList.presence ?? detail.presence,
        read_receipts: readReceipts,
      }
    }
    return detail
  }, [selectedChatId, singleChatData, chats, projectedSingleChat])

  const singleChatStatus: "loading" | "error" | "unavailable" | null =
    !selectedChatId || activeChat
      ? null
      : singleChatFetching
        ? "loading"
        : singleChatError
          ? "error"
          : singleChatData === null
            ? "unavailable"
            : "loading"

  const transformedMessages = useMemo(() => {
    // Find the LAST message the current user sent that has been
    // read, so only THAT one renders the "Seen · HH:MM" marker (Telegram 1-on-1
    // style). Survives a newer *unread* sent message: the marker stays on the
    // last *read* one. Single reverse scan (≤200 buffered messages).
    const lastReadId =
      [...messages].reverse().find((m) => m.sender_id === user?.id && m.read_at)?.id ?? null
    const now = new Date()
    return messages.map((m, i) => {
      const isMe = m.sender_id === user?.id
      // A message can arrive without its author's display name (a live frame
      // whose sender profile was not loaded); the chat's member list names them.
      const participant = isMe
        ? undefined
        : activeChat?.participants.find((p) => p.id === m.sender_id)
      // Date dividers + sender grouping. `prev` is the previous
      // message in chronological (ascending) order. A new calendar day shows a
      // divider AND always starts a new group (the avatar reappears); a different
      // sender or a > GROUP_GAP_MS gap also starts a new group. The absolute-date
      // label MUST pass i18n.language (formatMessageTime above is locale-less →
      // always en-US; the divider must localize). Calendar days are those of the
      // campus display zone. `now` is a current-time snapshot computed once per
      // memo run — intentionally NOT in the dep array (it would defeat
      // memoization; the relative labels refresh on the next message/auth/
      // language/zone change, which is sufficient).
      const prev = messages[i - 1]
      const createdAt = new Date(m.created_at)
      const showDateDivider =
        !prev ||
        getCampusDateKey(createdAt, displayTimeZone) !==
          getCampusDateKey(prev.created_at, displayTimeZone)
      let dateLabel: string | undefined
      if (showDateDivider) {
        const relativeDay = getCampusRelativeDay(createdAt, now, displayTimeZone)
        if (relativeDay === "today") {
          dateLabel = t("messenger:dateDivider.today")
        } else if (relativeDay === "yesterday") {
          dateLabel = t("messenger:dateDivider.yesterday")
        } else {
          dateLabel = formatCampusDate(
            m.created_at,
            presets.chatGroup,
            i18n.language,
            displayTimeZone
          )
        }
      }
      const isGroupStart =
        !prev ||
        showDateDivider ||
        prev.sender_id !== m.sender_id ||
        createdAt.getTime() - new Date(prev.created_at).getTime() > GROUP_GAP_MS

      let seenByCount: number | undefined
      let seenByTotal: number | undefined
      if (activeChat?.chat_type === "group" && isMe) {
        const others = activeChat.participants.filter((p) => p.id !== user?.id)
        seenByTotal = others.length
        seenByCount = others.filter((p) => {
          const receipt = activeChat.read_receipts?.find((r) => r.user_id === p.id)
          if (!receipt) return false
          const receiptTime = messageEpochMicroseconds(receipt.last_read_at)
          const createdAtTime = messageEpochMicroseconds(m.created_at)
          return receiptTime !== null && createdAtTime !== null && receiptTime >= createdAtTime
        }).length
      }
      const isRead = seenByCount !== undefined ? seenByCount > 0 : m.read_status

      return {
        id: m.id,
        senderId: String(m.sender_id),
        senderName: isMe
          ? user?.full_name || t("messenger:senderYou")
          : m.sender?.full_name || participant?.full_name || t("messenger:unknownUser"),
        senderAvatar: isMe
          ? user?.avatar_url || ""
          : m.sender?.avatar_url || participant?.avatar_url || "",
        text: m.content,
        timestamp: formatMessageTime(m.created_at, displayTimeZone),
        isMe,
        status: (isRead ? "read" : "sent") as "read" | "sent",
        readAt: m.read_at ?? null,
        readAtLabel: m.read_at ? formatMessageTime(m.read_at, displayTimeZone) : undefined,
        isLastRead: m.id === lastReadId,
        seenByCount,
        seenByTotal,
        // Edit/soft-delete UI fields. editedAtLabel feeds the
        // "(edited)" tooltip; deletedAt set => ChatWindow renders the tombstone.
        editedAt: m.edited_at ?? null,
        editedAtLabel: m.edited_at ? formatMessageTime(m.edited_at, displayTimeZone) : undefined,
        deletedAt: m.deleted_at ?? null,
        attachments: m.attachments?.map((a) => ({
          id: a.id,
          url: a.url,
          type: a.file_type,
          name: a.filename,
          size: a.size,
        })),
        // Map API reaction aggregates (snake_case) → UI shape
        // (camelCase reactedByMe). Server-computed reacted_by_me on GET /messages;
        // the optimistic toggle + WS delta keep it live thereafter.
        reactions: m.reactions?.map((r) => ({
          emoji: r.emoji,
          count: r.count,
          reactedByMe: r.reacted_by_me,
        })),
        // Map the API reply preview (snake_case) → UI shape. isMe is
        // resolved HERE (reply_to.sender_id === user.id) so ChatWindow renders the
        // "You" vs name author label without a currentUserId prop. null when not a
        // reply (or the target was hard-deleted → SET NULL nulled the ref).
        replyTo: m.reply_to
          ? {
              id: m.reply_to.id,
              senderName: m.reply_to.sender_name,
              isMe: m.reply_to.sender_id === user?.id,
              text: m.reply_to.content,
              deletedAt: m.reply_to.deleted_at ?? null,
            }
          : null,
        // Denormalized "Forwarded from X" label (snapshot-copy
        // forwarding). null/absent for non-forwards; ChatWindow renders the chip.
        forwardedFromName: m.forwarded_from_name ?? null,
        // Message-list annotations (date divider + grouping).
        showDateDivider,
        dateLabel,
        isGroupStart,
      }
    })
  }, [
    messages,
    user?.id,
    user?.full_name,
    user?.avatar_url,
    t,
    i18n.language,
    activeChat,
    displayTimeZone,
  ])

  // Opening a chat marks it read and refetches the list, so the divider uses
  // the count the chat held as it opened. A list cached before this screen
  // mounted may predate messages that arrived meanwhile: it is trusted only
  // once a fetch since mount has landed. A chat the list lacks (direct URL, a
  // later page) takes its count from its own fresh detail response. Until
  // that source has settled the chat is not marked read (see markAsRead
  // below), or the server could zero the count before it was captured.
  const chatsSettlementCountRef = useRef(chatsSettlementCount)
  useIsomorphicLayoutEffect(() => {
    chatsSettlementCountRef.current = chatsSettlementCount
  }, [chatsSettlementCount])

  const chatVisitKey =
    accountId && selectedChatId ? JSON.stringify([accountId, selectedChatId]) : null
  const [visitRefresh, setVisitRefresh] = useState<{
    visitKey: string | null
    settlementCount: number
    settled: boolean
  }>(() => ({ visitKey: chatVisitKey, settlementCount: chatsSettlementCount, settled: false }))

  useEffect(() => {
    if (visitRefresh.visitKey === chatVisitKey) return
    setVisitRefresh({
      visitKey: chatVisitKey,
      settlementCount: chatsSettlementCountRef.current,
      settled: false,
    })
    if (chatVisitKey) void refetchChats()
  }, [chatVisitKey, visitRefresh.visitKey, refetchChats])

  // Latched: a later reread of the list must not stop the chat from being read.
  const visitAnswered =
    chatVisitKey !== null &&
    visitRefresh.visitKey === chatVisitKey &&
    (visitRefresh.settled ||
      (chatsSettlementCount > visitRefresh.settlementCount && !chatsFetching))

  useEffect(() => {
    if (visitAnswered && !visitRefresh.settled) {
      setVisitRefresh((current) => ({ ...current, settled: true }))
    }
  }, [visitAnswered, visitRefresh.settled])

  const listSettledForVisit = chatVisitKey === null ? !chatsFetching : visitAnswered
  const unreadSourceSettled = listSettledForVisit && (selectedChatListed || !singleChatFetching)
  const unreadDivider = useUnreadDivider({
    scope: chatVisitKey,
    unreadCount: activeChat && unreadSourceSettled ? activeChat.unread_count : null,
    messages,
    historySettled: !messagesLoading && !messagesFetching,
    currentUserId: user?.id,
  })

  // --- Optimistic UI ---

  // The send's success handler adds the server row while its transition is still
  // open. A confirmed optimistic row must leave at that moment, or both would render.
  const [confirmedOptimisticIds, setConfirmedOptimisticIds] =
    useState<ReadonlySet<string>>(NO_CONFIRMED_SENDS)
  const [pendingOptimisticMessages, addOptimisticMessage] = useOptimistic(
    NO_PENDING_SENDS,
    (state: readonly PendingOptimisticMessage[], pending: PendingOptimisticMessage) =>
      confirmedOptimisticIds.has(pending.message.id) ? state : [...state, pending]
  )
  const optimisticMessages = useMemo<UiMessage[]>(() => {
    const pendingForChat = pendingOptimisticMessages
      .filter((entry) => entry.chatId === selectedChatId)
      .map((entry) => entry.message)
    return pendingForChat.length > 0
      ? [...transformedMessages, ...pendingForChat]
      : transformedMessages
  }, [transformedMessages, pendingOptimisticMessages, selectedChatId])

  const revokeOwnedBlobUrls = useCallback((urls: readonly string[]) => {
    for (const url of urls) {
      // Settlement and unmount may race. Only the owner that successfully
      // removes the URL from the shared outstanding set performs the revoke.
      if (blobUrlsRef.current.delete(url)) URL.revokeObjectURL(url)
    }
  }, [])

  // --- Mutations ---

  const sendMessageMutation = useMutation({
    mutationKey: SEND_MESSAGE_MUTATION_KEY,
    meta: { persist: false },
    // ReplyToMessageId threaded into the existing send mutation (no
    // separate mutation): the FormData append is conditional in chatApi.sendMessage.
    mutationFn: ({
      chatId,
      content,
      files,
      replyToMessageId,
      idempotencyKey,
      optimisticBlobUrls: _optimisticBlobUrls,
      optimisticId: _optimisticId,
    }: {
      chatId: string
      content: string
      files?: File[]
      replyToMessageId?: string
      idempotencyKey: string
      optimisticBlobUrls: string[]
      optimisticId: string
    }) => chatApi.sendMessage(chatId, content, files, replyToMessageId, idempotencyKey),
    onSuccess: (newMessage, variables) => {
      setConfirmedOptimisticIds((current) => new Set(current).add(variables.optimisticId))
      queryClient.setQueryData<MessagesListResponse | undefined>(
        ["messages", variables.chatId],
        (old) => {
          const items = old?.items ?? []
          if (items.some((m) => m.id === newMessage.id)) return old
          // Keep HTTP completions in backend (created_at, id) order without
          // applying the live WebSocket cache cap to previously loaded history.
          // Invalid timestamps retain arrival order rather than guessing an edge.
          const insertionIndex = items.some(
            (message) => compareMessageOrder(newMessage, message) === null
          )
            ? -1
            : items.findIndex((message) => compareMessageOrder(newMessage, message)! < 0)
          return {
            has_more: old?.has_more ?? false,
            next_cursor: old?.next_cursor ?? null,
            items:
              insertionIndex < 0
                ? [...items, newMessage]
                : [...items.slice(0, insertionIndex), newMessage, ...items.slice(insertionIndex)],
          }
        }
      )
      queryClient.invalidateQueries({ queryKey: ["chats"] })
      revokeOwnedBlobUrls(variables.optimisticBlobUrls)
    },
    onError: (_error, variables) => {
      revokeOwnedBlobUrls(variables.optimisticBlobUrls)
    },
  })

  const markReadMutation = useMutation({
    mutationFn: (chatId: string) => chatApi.markRead(chatId),
    onSuccess: (_result, chatId) => {
      reportMarkReadSucceeded(chatId)
      queryClient.invalidateQueries({ queryKey: ["chats"] })
      // Reading a chat also reads its message alerts in the notifications bell.
      queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
    },
    // The bell stops hiding the chat's entries: the server still holds them unread.
    onError: (_error, chatId) => reportMarkReadFailed(chatId),
  })

  const createChatMutation = useMutation({
    mutationFn: (participantId: string) => chatApi.createChat(participantId),
    onSuccess: (newChat) => {
      queryClient.invalidateQueries({ queryKey: ["chats"] })
      navigate({ to: "/messenger/$chatId", params: { chatId: newChat.id }, ignoreBlocker: true })
      setIsNewChatModalOpen(false)
    },
  })

  // create a named group chat (creator auto-included by the
  // backend). On success: invalidate the chat list, navigate to the new group,
  // close the modal. No optimism — the server assigns the id + the member set.
  const createGroupMutation = useMutation({
    mutationFn: ({ name, participantIds }: { name: string; participantIds: string[] }) =>
      chatApi.createGroup(name, participantIds),
    onSuccess: (newChat) => {
      queryClient.invalidateQueries({ queryKey: ["chats"] })
      navigate({ to: "/messenger/$chatId", params: { chatId: newChat.id }, ignoreBlocker: true })
      setIsNewChatModalOpen(false)
    },
  })

  // group member management. Each invalidates the chat list
  // + the active chat detail so the panel + header reflect the change (
  // read_receipts ride the ["chats", id] slot, so its detail is refreshed too).
  const renameChatMutation = useMutation({
    mutationFn: ({ chatId, name }: { chatId: string; name: string }) =>
      chatApi.renameChat(chatId, name),
    onSuccess: (_data, { chatId }) => {
      queryClient.invalidateQueries({ queryKey: ["chats"] })
      queryClient.invalidateQueries({ queryKey: ["chats", chatId] })
    },
  })

  const addParticipantMutation = useMutation({
    mutationFn: ({ chatId, userId }: { chatId: string; userId: string }) =>
      chatApi.addParticipant(chatId, userId),
    onSuccess: (_data, { chatId }) => {
      queryClient.invalidateQueries({ queryKey: ["chats"] })
      queryClient.invalidateQueries({ queryKey: ["chats", chatId] })
    },
  })

  const removeParticipantMutation = useMutation({
    mutationFn: ({ chatId, userId }: { chatId: string; userId: string }) =>
      chatApi.removeParticipant(chatId, userId),
    onSuccess: (_data, { chatId, userId }) => {
      queryClient.invalidateQueries({ queryKey: ["chats"], exact: true })
      // Leaving (removing self) drops this group's cached detail, history, and
      // replay checkpoint; exit the route only if the reader is still viewing it.
      if (userId === user?.id) {
        if (selectedChatIdRef.current === chatId) {
          setDepartedChatId(chatId)
          setShowGroupInfo(false)
          navigate({ to: "/messenger", ignoreBlocker: true })
        }
        queryClient.removeQueries({ queryKey: ["chats", chatId], exact: true })
        queryClient.removeQueries({ queryKey: ["messages", chatId], exact: true })
        removeReplayCheckpoint(userId, chatId)
        return
      }
      queryClient.invalidateQueries({ queryKey: ["chats", chatId] })
    },
  })

  // Forward a message (snapshot-copy) into a destination chat. On
  // success: invalidate the dest message list + the chat list (the forward is a
  // new message there), close the picker, and navigate to the destination so
  // the user sees the forwarded message land (Telegram-style confirmation).
  const forwardMutation = useMutation({
    mutationFn: ({
      destChatId,
      sourceChatId,
      messageIds,
    }: {
      destChatId: string
      sourceChatId: string
      messageIds: string[]
    }) => chatApi.forwardMessages(destChatId, sourceChatId, messageIds),
    onSuccess: (_messages, { destChatId }) => {
      queryClient.invalidateQueries({ queryKey: ["messages", destChatId] })
      queryClient.invalidateQueries({ queryKey: ["chats"] })
      updateChatUi({ forwardSourceMessageId: null })
      navigate({ to: "/messenger/$chatId", params: { chatId: destChatId } })
    },
  })

  // Optimistic actions are projected over the canonical transport cache. A
  // failed request removes only its own projection; live frames stay intact.
  const clearChatMutation = useMutation({
    mutationFn: (variables: { chatId: string } & ReceiptCarrier) =>
      runMessengerOperation(queryClient, variables[OPERATION_RECEIPT], () =>
        chatApi.clearChat(variables.chatId)
      ),
    onMutate: (variables) => {
      const { chatId } = variables
      if (chatId === selectedChatIdRef.current) {
        olderHistoryAbortRef.current?.abort()
        olderHistoryAbortRef.current = null
        olderHistoryRequestRef.current = null
        setIsLoadingOlderMessages(false)
        setOlderMessagesError(false)
      }
      void queryClient.cancelQueries({ queryKey: ["messages", chatId] })
      void queryClient.cancelQueries({ queryKey: ["chats"] })
      variables[OPERATION_RECEIPT] = beginMessengerOperation(queryClient, accountId, chatId, {
        kind: "clear",
        refreshChats: () => fetchLoadedChats(queryClient),
      })
      setActionFailure(null)
      return variables[OPERATION_RECEIPT]
    },
    onError: (error, { chatId }, token) => {
      if (finishMessengerOperation(queryClient, token, false)) {
        setActionFailure({ accountId, chatId, error })
      }
    },
    onSuccess: (_data, _chatId, token) => {
      if (finishMessengerOperation(queryClient, token, true)) setShowChatMenu(false)
    },
  })

  const deleteChatMutation = useMutation({
    mutationFn: (variables: { chatId: string } & ReceiptCarrier) =>
      runMessengerOperation(queryClient, variables[OPERATION_RECEIPT], () =>
        chatApi.deleteChat(variables.chatId)
      ),
    onMutate: (variables) => {
      const { chatId } = variables
      void queryClient.cancelQueries({ queryKey: ["chats"] })
      variables[OPERATION_RECEIPT] = beginMessengerOperation(queryClient, accountId, chatId, {
        kind: "deleteChat",
      })
      setActionFailure(null)
      if (selectedChatId === chatId) navigate({ to: "/messenger" })
      return variables[OPERATION_RECEIPT]
    },
    onError: (error, { chatId }, token) => {
      if (finishMessengerOperation(queryClient, token, false)) {
        setActionFailure({ accountId, chatId, error })
      }
    },
    onSuccess: (_data, _chatId, token) => {
      if (finishMessengerOperation(queryClient, token, true)) setShowChatMenu(false)
    },
  })

  const editMessageMutation = useMutation({
    mutationFn: (
      variables: {
        chatId: string
        messageId: string
        content: string
      } & ReceiptCarrier
    ) =>
      runMessengerOperation(queryClient, variables[OPERATION_RECEIPT], () =>
        chatApi.editMessage(variables.chatId, variables.messageId, variables.content)
      ),
    onMutate: (variables) => {
      const { chatId, messageId, content } = variables
      void queryClient.cancelQueries({ queryKey: ["messages", chatId] })
      variables[OPERATION_RECEIPT] = beginMessengerOperation(queryClient, accountId, chatId, {
        kind: "edit",
        messageId,
        content,
      })
      setActionFailure(null)
      return variables[OPERATION_RECEIPT]
    },
    onError: (error, { chatId }, token) => {
      if (finishMessengerOperation(queryClient, token, false)) {
        setActionFailure({ accountId, chatId, error })
      }
    },
    onSuccess: (_data, _variables, token) => {
      finishMessengerOperation(queryClient, token, true)
    },
  })

  const deleteMessageMutation = useMutation({
    mutationFn: (variables: { chatId: string; messageId: string } & ReceiptCarrier) =>
      runMessengerOperation(queryClient, variables[OPERATION_RECEIPT], () =>
        chatApi.deleteMessage(variables.chatId, variables.messageId)
      ),
    onMutate: (variables) => {
      const { chatId, messageId } = variables
      void queryClient.cancelQueries({ queryKey: ["messages", chatId] })
      variables[OPERATION_RECEIPT] = beginMessengerOperation(queryClient, accountId, chatId, {
        kind: "deleteMessage",
        messageId,
      })
      setActionFailure(null)
      return variables[OPERATION_RECEIPT]
    },
    onError: (error, { chatId }, token) => {
      if (finishMessengerOperation(queryClient, token, false)) {
        setActionFailure({ accountId, chatId, error })
      }
    },
    onSuccess: (_data, _variables, token) => {
      finishMessengerOperation(queryClient, token, true)
    },
  })

  const toggleReactionMutation = useMutation({
    mutationFn: (
      variables: {
        chatId: string
        messageId: string
        emoji: string
        currentlyReacted: boolean
      } & ReceiptCarrier
    ) =>
      runMessengerOperation(queryClient, variables[OPERATION_RECEIPT], () =>
        variables.currentlyReacted
          ? chatApi.removeReaction(variables.chatId, variables.messageId, variables.emoji)
          : chatApi.addReaction(variables.chatId, variables.messageId, variables.emoji)
      ),
    onMutate: (variables) => {
      const { chatId, messageId, emoji, currentlyReacted } = variables
      void queryClient.cancelQueries({ queryKey: ["messages", chatId] })
      variables[OPERATION_RECEIPT] = beginMessengerOperation(queryClient, accountId, chatId, {
        kind: "reaction",
        messageId,
        emoji,
        reacted: !currentlyReacted,
      })
      setActionFailure(null)
      return variables[OPERATION_RECEIPT]
    },
    onError: (error, { chatId }, token) => {
      if (finishMessengerOperation(queryClient, token, false)) {
        setActionFailure({ accountId, chatId, error })
      }
    },
    onSuccess: (_data, _variables, token) => {
      finishMessengerOperation(queryClient, token, true)
    },
  })

  // A failure belongs to the dialog that raised it: reopening one starts clean.
  const resetCreateChat = createChatMutation.reset
  const resetCreateGroup = createGroupMutation.reset
  const resetForward = forwardMutation.reset
  const resetRename = renameChatMutation.reset
  const resetAddMember = addParticipantMutation.reset
  const resetRemoveMember = removeParticipantMutation.reset
  useEffect(() => {
    if (isNewChatModalOpen) return
    resetCreateChat()
    resetCreateGroup()
  }, [isNewChatModalOpen, resetCreateChat, resetCreateGroup])
  useEffect(() => {
    if (forwardSourceMessageId === null) resetForward()
  }, [forwardSourceMessageId, resetForward])
  useEffect(() => {
    if (showGroupInfo) return
    resetRename()
    resetAddMember()
    resetRemoveMember()
  }, [showGroupInfo, resetRename, resetAddMember, resetRemoveMember])

  // --- Handlers ---

  // Depend on the STABLE `.mutate`, not the whole mutation
  // object. React Query v5 returns a new result object on every status
  // transition (idle→pending→success), so `[markReadMutation]` makes this
  // callback unstable. The read effects below list it as a dependency; when
  // the open-effect fired on every run, an unstable markAsRead was an infinite
  // re-fire loop (mutate → status change → new object → new callback → effect
  // re-fires → mutate…), which only the rate-limiter (429) capped. `.mutate`
  // is referentially stable for the mutation's lifetime; React Compiler
  // re-derives memoization from this captured value, so the compiled callback
  // stays stable too.
  const markReadMutate = markReadMutation.mutate
  const markAsRead = useCallback(
    (chatId: string) => {
      markReadMutate(chatId)
    },
    [markReadMutate]
  )

  const tabVisible = useTabVisible()
  const readingChatId = chatBeingRead({ selectedChatId, unreadSourceSettled }, tabVisible)

  // Once per opened chat (or upon returning to a visible tab), and only after
  // its unread source has settled: the divider captures the count in that same
  // render, before this request can zero it. Keeping the ref across transient
  // unreadSourceSettled flickers avoids re-marking the same visible chat (for
  // example after deleting it removes it from the list).
  const openedReadChatRef = useRef<string | null>(null)
  useEffect(() => {
    if (!selectedChatId || !tabVisible) {
      openedReadChatRef.current = null
      return
    }
    if (openedReadChatRef.current === selectedChatId) return
    openedReadChatRef.current = null
    if (!unreadSourceSettled) return
    openedReadChatRef.current = selectedChatId
    markAsRead(selectedChatId)
  }, [selectedChatId, unreadSourceSettled, tabVisible, markAsRead])

  // Mark-read while the chat is open AND focused whenever a newer peer message
  // arrives, even when a capped 200-message window stops growing in length.
  const peerReadSnapshotRef = useRef<{
    chatId: string | null
    latestPeerId: string | null
  } | null>(null)
  useEffect(() => {
    const previous = peerReadSnapshotRef.current
    const latestPeerId = latestPeerMessageId(messages, user?.id)
    peerReadSnapshotRef.current = { chatId: selectedChatId, latestPeerId }
    const reading = chatBeingRead({ selectedChatId, unreadSourceSettled })
    if (
      reading === null ||
      previous === null ||
      previous.chatId !== reading ||
      latestPeerId === null ||
      latestPeerId === previous.latestPeerId
    )
      return
    markAsRead(reading)
  }, [messages, selectedChatId, unreadSourceSettled, markAsRead, user?.id])

  // The bell must not light up for a message this tab is already showing, so
  // the notifications hook is told which chat is being read: the one condition
  // above, shared rather than copied. The server cannot know it (ws-hub keeps
  // room membership private, and a joined background tab is not a reader), and
  // a guess there would store a false "read". An unread entry the bell sees for
  // that chat makes this tab mark the chat read through the normal path, which
  // finds the entry because it is committed or the list would not carry it.
  useEffect(() => {
    publishReadingChat(readingChatId)
    return () => publishReadingChat(null)
  }, [readingChatId])
  useEffect(() => onChatReadRequested(markAsRead), [markAsRead])

  // The hub took the open chat's room away. When the server says the chat no
  // longer exists, the view closes it; otherwise the usual queries decide.
  useEffect(() => {
    if (!accountId || !selectedChatId) return undefined
    let current = true
    const unsubscribe = onRoomRevocation((revokedChatId) => {
      if (revokedChatId !== selectedChatId) return
      const ownsSession = captureSessionEpoch()
      chatApi.getCurrentChat(revokedChatId).then(undefined, (error: unknown) => {
        if (!current || !ownsSession() || !isAxiosError(error) || error.response?.status !== 404) {
          return
        }
        // Leave first: queries removed under an open view would be fetched again.
        void Promise.resolve(navigate({ to: "/messenger", ignoreBlocker: true })).then(() => {
          if (!ownsSession()) return
          queryClient.removeQueries({ queryKey: ["messages", revokedChatId] })
          queryClient.removeQueries({ queryKey: ["chats", revokedChatId] })
        })
      })
    })
    return () => {
      current = false
      unsubscribe()
    }
  }, [selectedChatId, accountId, navigate, queryClient])

  // Room membership follows the logical account/room, not transport liveness.
  // sendJoin records the desired room while offline; the socket hook rejoins
  // it on open. A transient disconnect must not call sendLeave and erase the
  // observed replay-rejection debt that bounds automatic recovery.
  // Account changes still retire the old scope even when the route is unchanged.
  useEffect(() => {
    if (!accountId || !selectedChatId) return
    sendJoin(selectedChatId)
    return () => sendLeave(selectedChatId)
  }, [accountId, selectedChatId, sendJoin, sendLeave])

  // Refresh the open history after reconnect independently of room membership,
  // so frames missed while disconnected are recovered through REST.
  const previousConnectionRef = useRef(isConnected)
  useEffect(() => {
    const reconnected = !previousConnectionRef.current && isConnected
    previousConnectionRef.current = isConnected
    if (reconnected && selectedChatId) void refetchMessages()
  }, [selectedChatId, isConnected, refetchMessages])

  const handleSendMessage = (text: string, files: File[]): Promise<boolean | string> => {
    if (!selectedChatId) return Promise.resolve(false)
    const targetChatId = selectedChatId

    const replyToMessageId = replyingTo ? replyingTo.id : null
    const identity: SendPayloadIdentity = {
      owner: composeOwner,
      chatId: targetChatId,
      content: text,
      replyToMessageId,
      // Snapshot order and object identity; the caller may keep its mutable
      // File[] while the failed draft remains available for retry.
      files: [...files],
    }
    let sendAttempt = retryableSendAttemptRef.current
    if (!sendAttempt || !hasSameSendPayload(sendAttempt.identity, identity)) {
      sendAttempt = { identity, idempotencyKey: crypto.randomUUID() }
      retryableSendAttemptRef.current = sendAttempt
    }

    // This id is only for the optimistic UI row. The server idempotency key
    // above stays stable when an unchanged failed payload is retried.
    const tempId = crypto.randomUUID()
    const now = new Date()
    // Settled sends have no optimistic row left to hide.
    if (queryClient.isMutating({ mutationKey: SEND_MESSAGE_MUTATION_KEY }) === 0) {
      setConfirmedOptimisticIds(NO_CONFIRMED_SENDS)
    }

    // Track Blob URLs created here so the mutation onSuccess/
    // onError handlers can revoke them (preventing memory leak per-attachment).
    // UI-only message for optimistic update.
    const optimisticBlobUrls: string[] = []
    const optimisticMsg: UiMessage = {
      id: tempId,
      senderId: String(user?.id),
      senderName: user?.full_name ?? undefined,
      senderAvatar: user?.avatar_url || "",
      text,
      timestamp: formatMessageTime(now.toISOString(), displayTimeZone),
      isMe: true,
      status: "sent",
      isPending: true,
      // Optimistic reply preview from the in-compose replyingTo state
      // (copied verbatim; the server-confirmed message replaces this with the real
      // ReplyPreview). isMe is the QUOTED message's isMe so the bubble renders the
      // same "You" vs name label the refetch would. null when not replying.
      replyTo: replyingTo
        ? {
            id: replyingTo.id,
            senderName: replyingTo.senderName,
            isMe: replyingTo.isMe,
            text: replyingTo.text,
            deletedAt: null,
          }
        : null,
      attachments: files.map((f, i) => {
        const blobUrl = URL.createObjectURL(f)
        blobUrlsRef.current.add(blobUrl)
        optimisticBlobUrls.push(blobUrl)
        return {
          id: `${tempId}-${i}`,
          url: blobUrl,
          type: f.type.startsWith("image/") ? "image" : "file",
          name: f.name,
          size: f.size,
        }
      }),
    }

    const delivered = new Promise<boolean | string>((resolve) => {
      startTransition(async () => {
        addOptimisticMessage({ chatId: targetChatId, message: optimisticMsg })
        try {
          await sendMessageMutation.mutateAsync({
            chatId: targetChatId,
            content: text,
            files,
            replyToMessageId: replyToMessageId ?? undefined,
            idempotencyKey: sendAttempt.idempotencyKey,
            optimisticBlobUrls,
            optimisticId: tempId,
          })
          if (retryableSendAttemptRef.current === sendAttempt) {
            retryableSendAttemptRef.current = null
            if (replyToMessageId) {
              setReplyingToState((current) =>
                current?.owner === sendAttempt.identity.owner &&
                current.chatId === sendAttempt.identity.chatId &&
                current.id === replyToMessageId
                  ? null
                  : current
              )
            }
          }
          resolve(true)
        } catch (error) {
          // React Query's onError owns cleanup. Consuming the rejection keeps the
          // transition action from surfacing an already-handled send failure; the
          // false outcome, or the reason in words, tells the composer to keep its
          // draft.
          resolve(describeChatActionFailure(error, t, "") || false)
        }
      })
    })
    // Keep the reply target until confirmed success. A failed send leaves the
    // composer draft in place, so its retry must retain the same reply payload.
    return delivered
  }

  // Start replying to a message. Resolves from transformedMessages
  // (server-confirmed truth, NOT optimisticMessages): replying to a not-yet-sent
  // optimistic message would thread its tempId as reply_to_message_id → backend
  // 404. Deleted targets are skipped (you can't quote a tombstone). `isMe` +
  // senderName are carried so the chip + optimistic bubble label resolve identically.
  const handleStartReply = useCallback(
    (messageId: string) => {
      if (!selectedChatId) return
      const target = transformedMessages.find((m) => m.id === messageId)
      if (!target || target.deletedAt) return
      setReplyingToState({
        owner: composeOwner,
        chatId: selectedChatId,
        id: target.id,
        senderName: target.senderName!,
        isMe: target.isMe,
        text: target.text,
      })
    },
    [composeOwner, selectedChatId, transformedMessages]
  )

  const handleCancelReply = useCallback(() => {
    setReplyingToState((current) =>
      current?.owner === composeOwner && current.chatId === selectedChatId ? null : current
    )
  }, [composeOwner, selectedChatId])

  // Forward handlers. handleStartForward opens the ForwardModal for a
  // message (resolved from transformedMessages — server-confirmed truth, not an
  // optimistic temp id; deleted tombstones are skipped). handleCancelForward
  // closes it; handleForwardToChat dispatches the single-message forward to the
  // chosen destination (the backend endpoint accepts 1..N — the UI forwards one).
  const handleStartForward = useCallback(
    (messageId: string) => {
      const target = transformedMessages.find((m) => m.id === messageId)
      if (!target || target.deletedAt) return
      updateChatUi({ forwardSourceMessageId: messageId })
    },
    [transformedMessages, updateChatUi]
  )

  const handleCancelForward = useCallback(
    () => updateChatUi({ forwardSourceMessageId: null }),
    [updateChatUi]
  )

  const forwardMutate = forwardMutation.mutate
  const handleForwardToChat = useCallback(
    (destChatId: string) => {
      if (!forwardSourceMessageId || !selectedChatId) return
      forwardMutate({
        destChatId,
        sourceChatId: selectedChatId,
        messageIds: [forwardSourceMessageId],
      })
    },
    [forwardSourceMessageId, selectedChatId, forwardMutate]
  )

  const getOtherParticipant = useCallback(
    (chat: Chat) => {
      return chat.participants.find((p) => p.id !== user?.id)
    },
    [user?.id]
  )

  const profileScopeKey = JSON.stringify([
    selectedChatId,
    user?.id ?? null,
    activeChat ? (getOtherParticipant(activeChat)?.id ?? null) : null,
  ])
  const profileScopeRef = useRef(profileScopeKey)

  useIsomorphicLayoutEffect(() => {
    if (profileScopeRef.current === profileScopeKey) return
    profileScopeRef.current = profileScopeKey
    setProfileUser(null)
  }, [profileScopeKey])

  const handleCreateChat = (participantId: string) => {
    createChatMutation.mutate(participantId)
  }

  // create a group (name + ≥2 selected members; the backend
  // requires ≥3 total incl. the creator,). NewChatModal validates before
  // calling, so this just dispatches.
  const handleCreateGroup = (name: string, participantIds: string[]) => {
    createGroupMutation.mutate({ name, participantIds })
  }

  // group member-management handlers (the panel validates
  // owner-gating in the UI; the backend enforces it authoritatively).
  const handleRenameGroup = (name: string, onRenamed?: () => void) => {
    const chatId = selectedChatId
    const trimmed = name.trim()
    if (!chatId || !trimmed) return
    renameChatMutation.mutate({ chatId, name: trimmed }, { onSuccess: onRenamed })
  }

  const handleAddMember = (userId: string) => {
    const chatId = selectedChatId
    if (!chatId) return
    addParticipantMutation.mutate({ chatId, userId })
  }

  const handleRemoveMember = (userId: string) => {
    const chatId = selectedChatId
    if (!chatId) return
    const isSelf = userId === user?.id
    const dialog = {
      open: true,
      title: isSelf ? t("messenger:leaveGroup") : t("messenger:removeMemberTitle"),
      message: isSelf
        ? t("messenger:confirmLeaveGroupUnchecked")
        : t("messenger:confirmRemoveMember"),
      variant: "danger" as const,
      confirmText: isSelf ? t("messenger:leaveGroup") : t("messenger:removeMemberConfirm"),
      cancelText: t("common:buttons.cancel"),
      onConfirm: () => {
        removeParticipantMutation.mutate({ chatId, userId })
        setConfirmDialog(null)
      },
    }
    setConfirmDialog(dialog)
    if (!isSelf) return
    // Nothing tells the members who stay that the others have left, so a cached
    // roster may be out of date. Until the server answers, and if it does not,
    // the wording above is true either way.
    chatApi.getCurrentChat(chatId).then(
      ({ participants }) => {
        const message = isLastMember(participants, userId)
          ? t("messenger:confirmLeaveGroupLast")
          : t("messenger:confirmLeaveGroup")
        // Only the dialog that asked: it may be closed or replaced by now.
        setConfirmDialogState((shown) =>
          shown?.dialog === dialog ? { ...shown, dialog: { ...dialog, message } } : shown
        )
      },
      () => undefined
    )
  }

  const handleClearChat = () => {
    if (!selectedChatId) return
    setConfirmDialog({
      open: true,
      // Removed positional `t(key, fallback)` antipattern
      // (baseline). All 5 keys verified
      // present in messenger.json EN + RU locales previous (clearChatTitle,
      // confirmClear, deleteChatTitle, confirmDelete, profileLoadError).
      title: t("messenger:clearChatTitle"),
      message: t("messenger:confirmClear"),
      variant: "warning",
      confirmText: t("common:buttons.clear"),
      cancelText: t("common:buttons.cancel"),
      onConfirm: () => {
        clearChatMutation.mutate({ chatId: selectedChatId })
        setConfirmDialog(null)
      },
    })
  }

  const handleDeleteChat = () => {
    if (!selectedChatId) return
    setConfirmDialog({
      open: true,
      title: t("messenger:deleteChatTitle"),
      message: t("messenger:confirmDelete"),
      variant: "danger",
      confirmText: t("common:buttons.delete"),
      cancelText: t("common:buttons.cancel"),
      onConfirm: () => {
        deleteChatMutation.mutate({ chatId: selectedChatId })
        setConfirmDialog(null)
      },
    })
  }

  // Inline message edit + soft-delete handlers.
  const handleEditMessage = (messageId: string, currentText: string) => {
    editAttemptGenerationRef.current += 1
    setEditDraft({ accountId, chatId: selectedChatId, messageId, content: currentText })
  }

  const handleCancelEdit = () => {
    editAttemptGenerationRef.current += 1
    setEditDraft(null)
  }

  const handleSaveEdit = (messageId: string) => {
    if (!selectedChatId) return
    const draft = editingMessageContent
    const content = draft.trim()
    const attemptGeneration = ++editAttemptGenerationRef.current
    // Close the editor immediately (optimistic — the mutation's onMutate already
    // updates the bubble). Empty edit = no-op (deletion is a separate action).
    setEditDraft(null)
    if (content) {
      editMessageMutation.mutate(
        { chatId: selectedChatId, messageId, content },
        {
          onError: () => {
            // Never overwrite a newer edit, explicit cancellation, or retired scope.
            if (editAttemptGenerationRef.current !== attemptGeneration) return
            setEditDraft({ accountId, chatId: selectedChatId, messageId, content: draft })
          },
        }
      )
    }
  }

  const handleDeleteMessage = (messageId: string) => {
    if (!selectedChatId) return
    const chatId = selectedChatId
    setConfirmDialog({
      open: true,
      title: t("messenger:deleteMessageTitle"),
      message: t("messenger:confirmDeleteMessage"),
      variant: "danger",
      confirmText: t("common:buttons.delete"),
      cancelText: t("common:buttons.cancel"),
      onConfirm: () => {
        deleteMessageMutation.mutate({ chatId, messageId })
        setConfirmDialog(null)
      },
    })
  }

  // Toggle an emoji reaction on a message (any participant, any
  // message). Reads currentlyReacted from the LIVE cache (not the `messages`
  // closure) so the deps stay stable; depends on the referentially-stable
  // `.mutate` (lesson — the mutation object changes per status).
  const toggleReactionMutate = toggleReactionMutation.mutate
  const handleToggleReaction = useCallback(
    (messageId: string, emoji: string) => {
      if (!selectedChatId) return
      const current = projectMessengerMessages(
        queryClient,
        accountId,
        selectedChatId,
        queryClient.getQueryData<MessagesListResponse>(["messages", selectedChatId])
      )
      const msg = current?.items.find((m) => m.id === messageId)
      const currentlyReacted =
        msg?.reactions?.some((r) => r.emoji === emoji && r.reacted_by_me) ?? false
      toggleReactionMutate({ chatId: selectedChatId, messageId, emoji, currentlyReacted })
    },
    [selectedChatId, queryClient, accountId, toggleReactionMutate]
  )

  const handleViewProfile = () => {
    setShowChatMenu(false)
    const other = activeChat && getOtherParticipant(activeChat)
    if (!other) return
    // The chat already carries the peer's public profile; the API has no
    // per-user read endpoint to ask again.
    setProfileUser({
      id: other.id,
      full_name: other.full_name,
      avatar_url: other.avatar_url,
      is_active: other.is_active,
    })
  }

  const handleCloseProfile = () => {
    setProfileUser(null)
  }

  // The failed rename, add or removal; each starts clean on its next attempt.
  const groupActionFailure =
    renameChatMutation.error ?? addParticipantMutation.error ?? removeParticipantMutation.error

  // Derived Data
  // branch DM vs. group via chatDisplayInfo. A group row shows
  // chat.name + the GroupAvatar glyph (avatar="") + no presence dot; a DM keeps
  // the peer's profile name/avatar/presence (the prior path, now centralized).
  const contacts = useMemo<Contact[]>(
    () =>
      chats.map((chat) => {
        const display = chatDisplayInfo(chat, user?.id, t)
        const otherId = display.otherParticipant?.id
        const status =
          otherId && Object.hasOwn(presenceMap, otherId) ? presenceMap[otherId] : undefined
        return {
          id: chat.id,
          name: display.name,
          avatar: display.avatar,
          lastMessage: chat.last_message?.content || "",
          lastMessageTime: chat.last_message
            ? formatMessageTime(chat.last_message.created_at, displayTimeZone)
            : "",
          unread: chat.unread_count,
          online: display.isGroup ? false : (status?.active ?? false),
          isGroup: display.isGroup,
          memberCount: display.memberCount,
        }
      }),
    [chats, user?.id, t, presenceMap, displayTimeZone]
  )

  // the active chat's resolved identity for the ChatArea header
  // (group name + "{n} members" vs the DM peer's name + presence).
  const activeChatDisplay = useMemo(
    () => (activeChat ? chatDisplayInfo(activeChat, user?.id, t) : null),
    [activeChat, user?.id, t]
  )

  return {
    // State
    selectedChatId,
    activeChat,
    activeChatDisplay,
    isNewChatModalOpen,
    setIsNewChatModalOpen,
    showSearchInChat,
    setShowSearchInChat,
    searchQuery,
    setSearchQuery,
    showChatMenu,
    setShowChatMenu,

    // Data
    contacts,
    messages: optimisticMessages,
    firstUnreadMessageId: unreadDivider.firstUnreadMessageId,
    // An open chat whose divider may still appear: the list opens at it once known.
    unreadDividerPending: selectedChatId !== null && !unreadDivider.resolved,
    hasMoreMessages: messagesData?.has_more ?? false,
    isLoadingOlderMessages,
    olderMessagesError,
    handleLoadOlderMessages,
    chatsLoading,
    chatsFetching,
    hasMoreChats: Boolean(canonicalChats?.has_more && canonicalChats.next_cursor),
    isLoadingMoreChats,
    moreChatsError,
    handleLoadMoreChats,
    messagesLoading,
    // fetch-failure flags + refetch handles for
    // ContactList + ChatWindow error empty-state branches with retry CTA.
    chatsError,
    refetchChats,
    singleChatStatus,
    refetchSingleChat,
    messagesError,
    refetchMessages,

    // Profile
    profileUser,
    handleViewProfile,
    handleCloseProfile,
    getOtherParticipant,
    presenceMap,

    // Dialogs
    confirmDialog,
    setConfirmDialog,

    // Actions
    handleSendMessage,
    handleCreateChat,
    handleCreateGroup,
    isCreatingGroup: createGroupMutation.isPending,
    chatError: createChatMutation.isError
      ? describeChatActionFailure(createChatMutation.error, t, t("messenger:error.actionFailed"))
      : null,
    groupError: createGroupMutation.isError
      ? describeChatActionFailure(createGroupMutation.error, t, t("messenger:error.actionFailed"))
      : null,

    // group info panel + member management
    currentUserId: user?.id,
    // Chat destruction is an admin-only capability. Keep the role decision in
    // the authenticated controller and pass a narrow capability to the view;
    // the backend remains the authoritative authorization boundary.
    canManageChat: user?.role === "admin",
    showGroupInfo,
    setShowGroupInfo,
    handleRenameGroup,
    handleAddMember,
    handleRemoveMember,
    isRenamingGroup: renameChatMutation.isPending,
    isAddingMember: addParticipantMutation.isPending,
    groupActionError: groupActionFailure
      ? describeChatActionFailure(groupActionFailure, t, t("messenger:error.actionFailed"))
      : null,
    handleClearChat,
    handleDeleteChat,
    actionError:
      actionFailure?.accountId === accountId &&
      (selectedChatId === null || selectedChatId === actionFailure.chatId)
        ? describeChatActionFailure(actionFailure.error, t, t("messenger:error.actionFailed"))
        : null,
    dismissActionError: () => setActionFailure(null),

    // Message edit + soft-delete
    editingMessageId,
    editingMessageContent,
    setEditingMessageContent,
    handleEditMessage,
    handleSaveEdit,
    handleCancelEdit,
    handleDeleteMessage,

    // Message reactions
    handleToggleReaction,

    // Reply/quote
    replyingTo,
    handleStartReply,
    handleCancelReply,

    // Message forwarding (snapshot-copy)
    forwardSourceMessageId,
    handleStartForward,
    handleCancelForward,
    handleForwardToChat,
    isForwarding: forwardMutation.isPending,
    forwardError: forwardMutation.isError
      ? describeChatActionFailure(forwardMutation.error, t, t("messenger:error.actionFailed"))
      : null,
  }
}
