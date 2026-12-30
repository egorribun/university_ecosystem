import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query"

import { logWarning } from "@/app/logger"
import { requestReadOfSeenEntries, useReadingChatId, useUncountedChatId } from "@/hooks/chatReading"
import { useAuthBootstrapPending, useAuthBootstrapQueryGate } from "@/contexts/AuthBootstrapContext"
import { PUSH_NOTIFICATION_MESSAGE_TYPE } from "@/constants/serviceWorkerMessages"
import { resolveNotificationAppPath } from "@/notifications/contract"
import {
  getCurrentPushUserId,
  getCurrentPushIdentitySnapshot,
  subscribeToPushIdentity,
  type PushIdentitySnapshot,
} from "@/push/pushMessageBus"
import {
  clearNotifications as clearNotificationsRequest,
  fetchNotificationsList,
  checkSchedule as checkScheduleRequest,
  markAllNotificationsRead as markAllNotificationsReadRequest,
  markNotificationRead as markNotificationReadRequest,
  type NotificationEntry,
  type NotificationsListResult,
} from "@/api/notifications"

type NotificationItem = NotificationEntry & { link?: string }

type NotificationsResponse = NotificationsListResult

type NormalizedNotificationsResponse = {
  items: NotificationItem[]
  unread: number
  hasMore: boolean
  nextCursor: string | null
}

export const NOTIFICATIONS_QUERY_KEY = ["notifications", "list"] as const
const NOTIFICATIONS_SYNC_CHANNEL = "ecosystem.notifications.sync"

type SharedSyncChannel = {
  channel: BroadcastChannel
  refs: number
  onMessage: () => void
}

const sharedSyncChannels = new WeakMap<QueryClient, SharedSyncChannel>()

function acquireSyncChannel(queryClient: QueryClient): SharedSyncChannel | null {
  const existing = sharedSyncChannels.get(queryClient)
  if (existing) {
    existing.refs += 1
    return existing
  }
  if (typeof BroadcastChannel === "undefined") return null
  let channel: BroadcastChannel
  try {
    channel = new BroadcastChannel(NOTIFICATIONS_SYNC_CHANNEL)
  } catch (error: unknown) {
    logWarning("Cross-tab notification sync is unavailable", error)
    return null
  }
  const onMessage = () => {
    void queryClient
      .invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
      .catch((error: unknown) => {
        logWarning("Failed to refresh notifications after a cross-tab sync", error)
      })
  }
  channel.addEventListener("message", onMessage)
  const entry: SharedSyncChannel = { channel, refs: 1, onMessage }
  sharedSyncChannels.set(queryClient, entry)
  return entry
}

function releaseSyncChannel(queryClient: QueryClient, entry: SharedSyncChannel): void {
  entry.refs -= 1
  if (entry.refs > 0) return
  sharedSyncChannels.delete(queryClient)
  entry.channel.removeEventListener("message", entry.onMessage)
  try {
    entry.channel.close()
  } catch (error: unknown) {
    logWarning("Failed to close notification sync channel", error)
  }
}

// The server answers the schedule check from a per-user budget of 60 a minute. Every
// bell on the page mounts the hook, so the check is shared per client for a minute: the
// budget is spent once, not once per bell. The check is background work (see
// `checkSchedule`): a 429 holds back only the check itself until its own Retry-After and
// never starts the client-wide wait that holds back every other request. The check asks
// at mount, before the account is confirmed, as it always did; the server knows the account
// from the cookie, so a check made before confirmation counts for the account that
// confirms next. Only a different confirmed account asks again. The record lives
// outside the query cache because an identity change clears every query, and the
// bells that remount afterwards must not post again within the minute.
export const SCHEDULE_CHECK_FRESH_MS = 60_000

type ScheduleCheckReply = { items: NotificationEntry[] }
type ScheduleCheck = {
  ownerId: string | null
  startedAt: number
  reply: Promise<ScheduleCheckReply>
}

const scheduleChecks = new WeakMap<QueryClient, ScheduleCheck>()

// The language the cached list was asked for in: the server words every entry in
// the language of the request. Per client, so that several bells reload it once.
const listLanguages = new WeakMap<QueryClient, string>()

function shareScheduleCheck(qc: QueryClient, ownerId: string | null): Promise<ScheduleCheckReply> {
  const current = scheduleChecks.get(qc)
  if (
    current &&
    Date.now() - current.startedAt < SCHEDULE_CHECK_FRESH_MS &&
    (ownerId === null || current.ownerId === null || current.ownerId === ownerId)
  ) {
    current.ownerId ??= ownerId
    return current.reply
  }
  const check: ScheduleCheck = {
    ownerId,
    startedAt: Date.now(),
    reply: checkScheduleRequest().then((reply) => ({ items: reply?.data?.items ?? [] })),
  }
  scheduleChecks.set(qc, check)
  // A failed check is not remembered: the next mount asks again.
  check.reply.catch(() => {
    if (scheduleChecks.get(qc) === check) scheduleChecks.delete(qc)
  })
  return check.reply
}

type NotificationPages = InfiniteData<NormalizedNotificationsResponse, string | undefined>

type MutationBinding = {
  ownerId: string
  ownerRevision: number
  failureKey: string
  attemptId: number
  mutationSequence: number
}

type MarkReadVariables = MutationBinding & {
  operation: "mark-read"
  notificationId: string
}

type MarkAllVariables = MutationBinding & { operation: "mark-all" }
type ClearVariables = MutationBinding & { operation: "clear" }
type NotificationMutationVariables = MarkReadVariables | MarkAllVariables | ClearVariables

type MutationWatermarks = {
  markAllSequence: number
  clearSequence: number
}

export type NotificationMutationFailure = NotificationMutationVariables

type MutationTarget =
  | { operation: "mark-read"; notificationId: string }
  | { operation: "mark-all" }
  | { operation: "clear" }

class NotificationAccountChangedError extends Error {
  constructor() {
    super("The notification account changed before the action completed")
    this.name = "NotificationAccountChangedError"
  }
}

class NotificationMutationSupersededError extends Error {
  constructor() {
    super("The notification action is no longer current")
    this.name = "NotificationMutationSupersededError"
  }
}

const assertMutationOwner = (variables: MutationBinding): void => {
  const activeIdentity = getCurrentPushIdentitySnapshot()
  if (
    variables.ownerId !== activeIdentity.userId ||
    variables.ownerRevision !== activeIdentity.revision
  ) {
    throw new NotificationAccountChangedError()
  }
}

const getMutationFailureKey = (
  ownerId: string,
  ownerRevision: number,
  target: MutationTarget
): string =>
  JSON.stringify([
    ownerId,
    ownerRevision,
    target.operation,
    "notificationId" in target ? target.notificationId : null,
  ])

const SERVER_PUSH_IDENTITY: PushIdentitySnapshot = {
  userId: null,
  revision: 0,
}

// Keeps the first occurrence: a later page can repeat an item after new arrivals shift the pages.
const uniqueById = (items: NotificationItem[]) => {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
}

const NO_ITEMS: NotificationItem[] = []

// The unread chat entries (chat.message, chat.reply) that link to this chat.
function unreadEntriesOfChat(
  items: readonly NotificationItem[],
  chatId: string | null
): NotificationItem[] {
  if (chatId === null) return NO_ITEMS
  const url = `/messenger/${chatId}`
  return items.filter(
    (item) => !item.read && item.type?.startsWith("chat.") === true && item.url === url
  )
}

// One list for the bell: the unread count and paging state come from the last loaded page,
// which is the freshest response.
function flattenNotificationPages(data: NotificationPages): NormalizedNotificationsResponse {
  const last = data.pages.at(-1)
  return {
    items: uniqueById(data.pages.flatMap((page) => page.items)),
    unread: last?.unread ?? 0,
    hasMore: last?.hasMore ?? false,
    nextCursor: last?.nextCursor ?? null,
  }
}

export function useNotifications() {
  const qc = useQueryClient()
  const { i18n } = useTranslation()
  const language = i18n.language
  const bootstrapPending = useAuthBootstrapPending()
  const gate = useAuthBootstrapQueryGate(qc, NOTIFICATIONS_QUERY_KEY)
  const identity = useSyncExternalStore(
    subscribeToPushIdentity,
    getCurrentPushIdentitySnapshot,
    () => SERVER_PUSH_IDENTITY
  )
  const ownerId = identity.userId
  const ownerRevision = identity.revision
  const [mutationFailuresByKey, setMutationFailuresByKey] = useState(
    () => new Map<string, NotificationMutationFailure>()
  )
  const mutationAttempts = useRef(new Map<string, number>())
  const mutationSequence = useRef(0)
  const mutationWatermarks = useRef(new Map<string, MutationWatermarks>())
  const markReadSucceededAtSequence = useRef(new Map<string, number>())
  const seenLiveNotificationIds = useRef(new Set<string>())
  const mutationFailures = Array.from(mutationFailuresByKey.values()).filter(
    (failure) => failure.ownerRevision === ownerRevision
  )

  useEffect(() => {
    mutationAttempts.current.clear()
    mutationWatermarks.current.clear()
    markReadSucceededAtSequence.current.clear()
    seenLiveNotificationIds.current.clear()
    setMutationFailuresByKey((current) => {
      const activeFailures = new Map(
        [...current].filter(([, failure]) => failure.ownerRevision === ownerRevision)
      )
      return activeFailures.size === current.size ? current : activeFailures
    })
  }, [ownerId, ownerRevision])

  const beginMutationAttempt = useCallback(
    <T extends MutationTarget>(target: T): (T & MutationBinding) | null => {
      const activeIdentity = getCurrentPushIdentitySnapshot()
      if (
        ownerId === null ||
        activeIdentity.userId !== ownerId ||
        activeIdentity.revision !== ownerRevision
      ) {
        return null
      }
      const failureKey = getMutationFailureKey(ownerId, ownerRevision, target)
      const attemptId = (mutationAttempts.current.get(failureKey) ?? 0) + 1
      mutationAttempts.current.set(failureKey, attemptId)
      mutationSequence.current += 1
      setMutationFailuresByKey((current) => {
        if (!current.has(failureKey)) return current
        const next = new Map(current)
        next.delete(failureKey)
        return next
      })
      return {
        ...target,
        ownerId,
        ownerRevision,
        failureKey,
        attemptId,
        mutationSequence: mutationSequence.current,
      }
    },
    [ownerId, ownerRevision]
  )

  const isCurrentAttempt = useCallback((variables: NotificationMutationVariables) => {
    const activeIdentity = getCurrentPushIdentitySnapshot()
    return (
      variables.ownerId === activeIdentity.userId &&
      variables.ownerRevision === activeIdentity.revision &&
      mutationAttempts.current.get(variables.failureKey) === variables.attemptId
    )
  }, [])

  const rememberMutationFailure = useCallback(
    (_error: unknown, variables: NotificationMutationVariables) => {
      if (!isCurrentAttempt(variables)) return
      const scopeKey = JSON.stringify([variables.ownerId, variables.ownerRevision])
      const watermarks = mutationWatermarks.current.get(scopeKey)
      if (
        watermarks &&
        (variables.mutationSequence < watermarks.clearSequence ||
          (variables.operation === "mark-read" &&
            variables.mutationSequence < watermarks.markAllSequence))
      ) {
        return
      }
      if (
        variables.operation === "mark-read" &&
        variables.mutationSequence <=
          (markReadSucceededAtSequence.current.get(variables.failureKey) ?? 0)
      ) {
        return
      }
      setMutationFailuresByKey((current) => {
        const next = new Map(current)
        next.set(variables.failureKey, variables)
        return next
      })
    },
    [isCurrentAttempt]
  )

  const finishMutationSuccess = useCallback(
    (_data: void, variables: NotificationMutationVariables) => {
      assertMutationOwner(variables)
      // A successful request must reconcile the shared list even if a newer
      // same-target attempt now owns the visible failure state. Refetching is
      // background work; it must not delay navigation after the API succeeds.
      void qc.invalidateQueries({ queryKey: ["notifications"] }).catch((error: unknown) => {
        logWarning("Failed to refresh notifications after a mutation", error)
      })
      try {
        sharedSyncChannels.get(qc)?.channel.postMessage({
          type: "notifications-updated",
          operation: variables.operation,
        })
      } catch (error: unknown) {
        logWarning("Failed to broadcast notification update across tabs", error)
      }

      if (variables.operation === "mark-read") {
        const currentSucceeded = markReadSucceededAtSequence.current.get(variables.failureKey) ?? 0
        markReadSucceededAtSequence.current.set(
          variables.failureKey,
          Math.max(currentSucceeded, mutationSequence.current)
        )
        setMutationFailuresByKey((currentFailures) => {
          if (!currentFailures.has(variables.failureKey)) return currentFailures
          const next = new Map(currentFailures)
          next.delete(variables.failureKey)
          return next
        })
      } else {
        const scopeKey = JSON.stringify([variables.ownerId, variables.ownerRevision])
        const current = mutationWatermarks.current.get(scopeKey) ?? {
          markAllSequence: 0,
          clearSequence: 0,
        }
        const next: MutationWatermarks =
          variables.operation === "mark-all"
            ? {
                ...current,
                markAllSequence: Math.max(current.markAllSequence, variables.mutationSequence),
              }
            : {
                ...current,
                clearSequence: Math.max(current.clearSequence, variables.mutationSequence),
              }
        mutationWatermarks.current.set(scopeKey, next)
        setMutationFailuresByKey((currentFailures) => {
          const retainedFailures = new Map(
            [...currentFailures].filter(([, failure]) => {
              if (failure.mutationSequence < next.clearSequence) return false
              if (
                failure.operation === "mark-read" &&
                failure.mutationSequence < next.markAllSequence
              ) {
                return false
              }
              return true
            })
          )
          return retainedFailures.size === currentFailures.size ? currentFailures : retainedFailures
        })
      }

      if (!isCurrentAttempt(variables)) {
        assertMutationOwner(variables)
        throw new NotificationMutationSupersededError()
      }
    },
    [isCurrentAttempt, qc]
  )

  const normalize = (data: NotificationsResponse): NormalizedNotificationsResponse => ({
    items: data.items.map((item) => ({
      ...item,
      link: resolveNotificationAppPath(item.url),
    })),
    unread: data.unread_count,
    hasMore: data.has_more,
    nextCursor: data.next_cursor ?? null,
  })
  // Paged list: every refetch (mutation, interval) replays the loaded pages, so
  // history that was paged in stays visible and its read state stays current.
  const list = useInfiniteQuery({
    queryKey: NOTIFICATIONS_QUERY_KEY,
    enabled: !bootstrapPending || (ownerId !== null && !gate.blocked),
    queryFn: async ({ pageParam, signal }) => {
      gate.cancelIfBlocked()
      const data = pageParam
        ? await fetchNotificationsList({ cursor: pageParam }, signal)
        : await fetchNotificationsList(undefined, signal)
      return normalize(data)
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore && lastPage.nextCursor ? lastPage.nextCursor : undefined,
    select: flattenNotificationPages,
    refetchInterval: 60000,
    refetchIntervalInBackground: false,
    staleTime: 30000,
    // Not persisted: a restored page younger than staleTime skipped the reload
    // fetch, so the unread badge stayed stale for up to a minute, and the rows
    // carry private chat and account text that need not sit in IndexedDB.
    meta: { persist: false },
  })

  // A switch of the language reloads the list at once, not at the next interval.
  useEffect(() => {
    const listed = listLanguages.get(qc)
    listLanguages.set(qc, language)
    if (listed === undefined || listed === language) return
    // A request already on its way still asks for the old language.
    void qc
      .cancelQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
      .then(() => qc.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY }))
  }, [language, qc])

  // Ask the server to generate reminders for classes about to start, in case
  // the background worker is idle. The server matches lessons by weekday and
  // time in the campus zone; nothing is compared on the client. The reply is the
  // newest notifications: when it carries one the loaded list lacks, refetch.
  // The shared check can settle after this bell unmounted; a reply or failure
  // that arrives then belongs to no mounted bell and is ignored.
  useEffect(() => {
    let mounted = true
    void shareScheduleCheck(qc, ownerId)
      .then((reply) => {
        if (!mounted) return
        const loaded = qc.getQueryData<NotificationPages>(NOTIFICATIONS_QUERY_KEY)
        if (!loaded) return
        const known = new Set(loaded.pages.flatMap((page) => page.items.map((item) => item.id)))
        if (reply.items.some((item) => !known.has(String(item.id)))) {
          void qc.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
        }
      })
      .catch((error: unknown) => {
        if (!mounted) return
        logWarning("Failed to generate schedule notifications", error)
      })
    return () => {
      mounted = false
    }
  }, [qc, ownerId])

  useEffect(() => {
    if (typeof navigator === "undefined" || !navigator.serviceWorker) return
    const handlePushMessage = (event: MessageEvent<unknown>) => {
      if (!event.data || typeof event.data !== "object") return
      const message = event.data as {
        type?: unknown
        notificationId?: unknown
        recipientUserId?: unknown
      }
      if (
        message.type !== PUSH_NOTIFICATION_MESSAGE_TYPE ||
        typeof message.notificationId !== "string" ||
        typeof message.recipientUserId !== "string" ||
        message.recipientUserId !== getCurrentPushUserId()
      ) {
        return
      }
      const notificationId = message.notificationId.trim()
      if (!notificationId || seenLiveNotificationIds.current.has(notificationId)) return
      if (seenLiveNotificationIds.current.size >= 256) {
        seenLiveNotificationIds.current.clear()
      }
      seenLiveNotificationIds.current.add(notificationId)
      void qc.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY })
    }
    navigator.serviceWorker.addEventListener("message", handlePushMessage)
    return () => navigator.serviceWorker.removeEventListener("message", handlePushMessage)
  }, [qc])

  useEffect(() => {
    const entry = acquireSyncChannel(qc)
    if (!entry) return
    return () => {
      releaseSyncChannel(qc, entry)
    }
  }, [qc])

  const markReadMutation = useMutation<void, unknown, MarkReadVariables>({
    mutationFn: async (variables) => {
      assertMutationOwner(variables)
      const { notificationId } = variables
      await markNotificationReadRequest(notificationId)
      assertMutationOwner(variables)
    },
    onError: rememberMutationFailure,
    onSuccess: finishMutationSuccess,
  })
  const markAllMutation = useMutation<void, unknown, MarkAllVariables>({
    mutationFn: async (variables) => {
      assertMutationOwner(variables)
      await markAllNotificationsReadRequest()
      assertMutationOwner(variables)
    },
    onError: rememberMutationFailure,
    onSuccess: finishMutationSuccess,
  })
  const clearMutation = useMutation<void, unknown, ClearVariables>({
    mutationFn: async (variables) => {
      assertMutationOwner(variables)
      await clearNotificationsRequest()
      assertMutationOwner(variables)
    },
    onError: rememberMutationFailure,
    onSuccess: finishMutationSuccess,
  })
  const mutateRead = markReadMutation.mutateAsync
  const mutateMarkAll = markAllMutation.mutateAsync
  const mutateClear = clearMutation.mutateAsync

  const markRead = useCallback(
    (notificationId: string): Promise<void> => {
      const variables = beginMutationAttempt({
        operation: "mark-read",
        notificationId,
      })
      return variables
        ? mutateRead(variables)
        : Promise.reject(new NotificationAccountChangedError())
    },
    [beginMutationAttempt, mutateRead]
  )
  const markAll = useCallback((): Promise<void> => {
    const variables = beginMutationAttempt({ operation: "mark-all" })
    return variables
      ? mutateMarkAll(variables)
      : Promise.reject(new NotificationAccountChangedError())
  }, [beginMutationAttempt, mutateMarkAll])
  const clearAll = useCallback((): Promise<void> => {
    const variables = beginMutationAttempt({ operation: "clear" })
    return variables
      ? mutateClear(variables)
      : Promise.reject(new NotificationAccountChangedError())
  }, [beginMutationAttempt, mutateClear])

  const retryMutationFailure = useCallback(
    (failure: NotificationMutationFailure): Promise<void> => {
      const activeIdentity = getCurrentPushIdentitySnapshot()
      if (
        ownerId === null ||
        failure.ownerId !== ownerId ||
        failure.ownerRevision !== ownerRevision ||
        activeIdentity.userId !== ownerId ||
        activeIdentity.revision !== ownerRevision
      ) {
        return Promise.reject(new NotificationAccountChangedError())
      }
      if (mutationFailuresByKey.get(failure.failureKey)?.attemptId !== failure.attemptId) {
        return Promise.reject(new NotificationMutationSupersededError())
      }
      if (failure.operation === "mark-read") return markRead(failure.notificationId)
      if (failure.operation === "mark-all") return markAll()
      return clearAll()
    },
    [ownerId, ownerRevision, mutationFailuresByKey, markRead, markAll, clearAll]
  )
  const fetchNextPage = list.fetchNextPage
  const fetchMore = useCallback(
    async (cursor?: string | null) => {
      if (!cursor) {
        return
      }
      await fetchNextPage()
    },
    [fetchNextPage]
  )

  // A message this tab is already showing must not light up the bell, not even
  // for a moment: the entries of the chat being read stay out of the list's
  // unread state until that chat's mark-read has failed. The server's state is
  // the truth, so a failure shows them unread again. Entries the bell has not
  // asked about yet make the messenger mark the chat read: they are committed
  // (the list carries them), so that mark-read finds them.
  const loadedItems = list.data?.items ?? NO_ITEMS
  const hasMoreLoaded = list.data?.hasMore ?? false
  const isListSettled = list.isSuccess && !list.isFetching
  useEffect(() => {
    if (!isListSettled) return
    const loadedById = new Map(loadedItems.map((item) => [item.id, item]))
    setMutationFailuresByKey((current) => {
      const retained = new Map(
        [...current].filter(([, failure]) => {
          if (failure.operation !== "mark-read") return true
          const item = loadedById.get(failure.notificationId)
          if (item !== undefined) return !item.read
          return hasMoreLoaded
        })
      )
      return retained.size === current.size ? current : retained
    })
  }, [isListSettled, hasMoreLoaded, loadedItems])
  const readingChatId = useReadingChatId()
  const uncountedChatId = useUncountedChatId()
  useEffect(() => {
    if (readingChatId === null) return
    requestReadOfSeenEntries(
      readingChatId,
      unreadEntriesOfChat(loadedItems, readingChatId).map((item) => item.id)
    )
  }, [readingChatId, loadedItems])
  const uncounted = unreadEntriesOfChat(loadedItems, uncountedChatId)
  const uncountedIds = new Set(uncounted.map((item) => item.id))
  return {
    data:
      uncounted.length === 0
        ? loadedItems
        : loadedItems.map((item) => (uncountedIds.has(item.id) ? { ...item, read: true } : item)),
    unreadCount: Math.max(0, (list.data?.unread ?? 0) - uncounted.length),
    hasMore: list.data?.hasMore ?? false,
    nextCursor: list.data?.nextCursor ?? null,
    // List data can arrive before auth confirms who may mutate it. Keep the
    // existing data visible, but expose readiness consistently to the bell.
    isLoading: list.isLoading || ownerId === null || (gate.blocked && list.isPending),
    isError: list.isError,
    error: list.error,
    isRefetching: list.isRefetching,
    refetch: list.refetch,
    markRead,
    markAll,
    clearAll,
    mutationFailures,
    retryMutationFailure,
    isMarkingAll:
      markAllMutation.isPending &&
      markAllMutation.variables.ownerId === ownerId &&
      markAllMutation.variables.ownerRevision === ownerRevision,
    isClearing:
      clearMutation.isPending &&
      clearMutation.variables.ownerId === ownerId &&
      clearMutation.variables.ownerRevision === ownerRevision,
    fetchMore,
    isFetchingMore: list.isFetchingNextPage,
    isFetchMoreError: list.isFetchNextPageError,
  }
}
