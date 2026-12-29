import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ChangeEvent } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { isAxiosError } from "axios"
import { deleteSubscription, fetchPushTopics, updatePushTopics } from "@/api/notifications"
import { logError, logWarning } from "@/app/logger"
import {
  isPushSupported,
  resolveServiceWorkerRegistration,
  ensurePushSubscription,
  setPushConsent,
  getPersistedTopics,
  getOwnedPushSubscription,
  setPersistedTopics,
} from "@/push/subscribe"
import {
  PUSH_SUBSCRIBE_TIMEOUT_MS,
  PushSubscribeTimeoutError,
  type PushConnectStatus,
} from "@/push/pushConnect"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { pushSubStorage } from "@/utils/storage"
import type { PushTopicsResponse } from "@/types/notifications"
import { useTranslation } from "react-i18next"
import {
  CANONICAL_NOTIFICATION_TOPICS,
  NOTIFICATION_TOPIC_LABEL_KEYS,
  normalizeNotificationTopics,
  type NotificationTopic,
} from "@/notifications/contract"

export type NotificationTopicKey = NotificationTopic

export const NOTIFICATION_TOPIC_KEYS: NotificationTopicKey[] = [...CANONICAL_NOTIFICATION_TOPICS]

const DEFAULT_NOTIFICATION_TOPICS: Record<NotificationTopicKey, boolean> = {
  "news.published": true,
  "schedule.changed": true,
  "events.published": true,
  "chat.message.created": true,
  "system.release": true,
}

export type NotificationToast = {
  text: string
  severity?: "success" | "info" | "warning" | "error"
}

export type UsePushPreferencesOptions = {
  onNotify?: (toast: NotificationToast) => void
}

function toTopicState(topics: readonly unknown[]): Record<NotificationTopicKey, boolean> {
  const selected = new Set(normalizeNotificationTopics(topics))
  return Object.fromEntries(
    NOTIFICATION_TOPIC_KEYS.map((key) => [key, selected.has(key)])
  ) as Record<NotificationTopicKey, boolean>
}

/** Only SSR lacks the Notification API; it renders the undecided state. */
const readNotificationPermission = (): NotificationPermission =>
  typeof Notification === "undefined" ? "default" : Notification.permission

/** The server's digest of a push endpoint (the start of its SHA-256). */
async function endpointFingerprint(endpoint: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12)
}

/** No answer from the server: offline, or the service worker gave up waiting. */
const isUnreachable = (error: unknown) =>
  isAxiosError(error) && (!error.response || error.response.status === 504)

/** The session answered for another account than the query was keyed by. */
class PushTopicsAccountChangedError extends Error {}

export function usePushPreferences(options?: UsePushPreferencesOptions) {
  const { onNotify } = options ?? {}
  const { t } = useTranslation(["notifications"])

  // SSR stubs, cache placeholders and hydrating sessions have no identity.
  const confirmedUserId = useAuthStore(getConfirmedUserId)
  const [sessionEpoch, sessionGeneration] = useSessionIdentity()
  const pushTopicsQuery = useQuery({
    queryKey: ["notifications", "push-topics", confirmedUserId],
    queryFn: async (): Promise<PushTopicsResponse> => {
      const isSessionCurrent = captureSessionEpoch(sessionEpoch)
      const response = await fetchPushTopics()
      // The session answered for whoever is signed in now; never store that
      // answer under the account this query was started for.
      if (getConfirmedUserId(useAuthStore.getState()) !== confirmedUserId || !isSessionCurrent()) {
        throw new PushTopicsAccountChangedError()
      }
      // The local copy only mirrors the server's canonical preference.
      setPersistedTopics(response.has_preferences ? response.topics : null, {
        userId: confirmedUserId,
      })
      return response
    },
    enabled: confirmedUserId !== null && isPushSupported(),
  })
  const serverTopics = pushTopicsQuery.data
  const { refetch: refetchTopics } = pushTopicsQuery
  // A list this device already knows stays on screen while the server cannot be
  // reached. The switch is different: it never trusts an old answer.
  const knownWhileUnreachable =
    isUnreachable(pushTopicsQuery.failureReason ?? pushTopicsQuery.error) &&
    (serverTopics !== undefined || getPersistedTopics({ userId: confirmedUserId }) !== undefined)
  // A toggle starts from an answer of the server, fetched now or kept from
  // earlier. A placeholder, or the list this browser only remembers, would
  // overwrite what the server stores (e.g. an opt-out made elsewhere).
  const topicsReady =
    pushTopicsQuery.isSuccess || (knownWhileUnreachable && serverTopics !== undefined)
  const [topicState, setTopicState] = useState<Record<NotificationTopicKey, boolean>>(() => ({
    ...DEFAULT_NOTIFICATION_TOPICS,
  }))
  const [pushSubscription, setPushSubscription] = useState<PushSubscription | null>(null)
  const [pendingTopicsOwner, setPendingTopicsOwner] = useState<string | null>(null)
  // Hydrate during render: server data wins; the cached mirror is only a
  // placeholder for a newly confirmed account until the server responds.
  const topicSource = serverTopics ?? confirmedUserId
  const [appliedTopicSource, setAppliedTopicSource] = useState<typeof topicSource>(null)
  // Topic writes in flight own the local choice: a server answer read before
  // them would otherwise overwrite it, and the next PATCH would resend it.
  const [topicWriteCount, setTopicWriteCount] = useState(0)
  const topicStateRef = useRef(topicState)
  const pendingTopicWritesRef = useRef(0)
  const topicWriteTailRef = useRef<Promise<void>>(Promise.resolve())
  const sessionScopeRef = useRef(0)
  const actionEpochRef = useRef(0)
  const hasPendingForUser = pendingTopicsOwner !== null && pendingTopicsOwner === confirmedUserId
  if (topicSource !== appliedTopicSource && topicWriteCount === 0) {
    setAppliedTopicSource(topicSource)
    if (!hasPendingForUser || pushSubscription !== null) {
      setTopicState(
        toTopicState(
          serverTopics
            ? serverTopics.has_preferences
              ? serverTopics.topics
              : NOTIFICATION_TOPIC_KEYS
            : (getPersistedTopics({ userId: confirmedUserId }) ?? NOTIFICATION_TOPIC_KEYS)
        )
      )
    }
  }
  // Topics chosen while notifications are off are sent explicitly on enable.
  const pendingExplicitTopicsRef = useRef<string[] | undefined>(undefined)
  // The endpoint the server no longer has; switching on replaces it.
  const droppedEndpointRef = useRef<string | undefined>(undefined)
  // Minimum topics dataUpdateCount required before reactive replacement may drop this subscription.
  const minTopicsUpdateCountRef = useRef<number>(0)
  const [pushSupported, setPushSupported] = useState(true)
  const [notificationPermission, setNotificationPermission] = useState(readNotificationPermission)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushConnectStatus, setPushConnectStatus] = useState<PushConnectStatus>("idle")
  const [pushInitializing, setPushInitializing] = useState(true)
  const queryClient = useQueryClient()
  const topicLabels = useMemo(
    () =>
      NOTIFICATION_TOPIC_KEYS.reduce(
        (acc, key) => {
          acc[key] = t(`notifications:topics.${NOTIFICATION_TOPIC_LABEL_KEYS[key]}`)
          return acc
        },
        {} as Record<NotificationTopicKey, string>
      ),
    [t]
  )

  const invalidatePushQueries = useCallback(() => {
    queryClient.invalidateQueries({
      predicate: (query) => {
        const key = query.queryKey
        if (!Array.isArray(key)) return false
        // Also matches the current-user query, ["users", "me"].
        return key.some((value) => value === "notifications" || value === "users")
      },
    })
  }, [queryClient])

  const notify = useCallback(
    (toast: NotificationToast) => {
      onNotify?.(toast)
    },
    [onNotify]
  )

  const [optimisticEnabled, setOptimisticEnabled] = useState<boolean | null>(null)

  const notificationsEnabled = optimisticEnabled ?? !!pushSubscription

  const permissionText = useMemo(
    () => t(`notifications:permission.${notificationPermission}`),
    [notificationPermission, t]
  )

  const enableNotifications = useCallback(async () => {
    const owner = confirmedUserId
    const isSessionCurrent = captureSessionEpoch(sessionEpoch)
    const isSameOwner = () =>
      getConfirmedUserId(useAuthStore.getState()) === owner && isSessionCurrent()
    if (!isSameOwner()) return
    if (!isPushSupported()) {
      setPushSupported(false)
      notify({ text: t("notifications:messages.browserUnsupported"), severity: "warning" })
      return
    }
    if (typeof Notification === "undefined") {
      notify({ text: t("notifications:messages.notificationsUnsupported"), severity: "warning" })
      return
    }

    const op = ++actionEpochRef.current
    // Optimistic update: instantly show enabled
    setOptimisticEnabled(true)
    setPushBusy(true)

    try {
      // Safari requires the native permission request to originate from the
      // button's user activation. Waiting for service-worker readiness first
      // can lose that activation before the browser sees this call.
      const requestedPermission =
        Notification.permission === "default"
          ? await Notification.requestPermission()
          : Notification.permission
      if (!isSameOwner()) return
      setNotificationPermission(requestedPermission)
      if (requestedPermission !== "granted") {
        notify({
          text:
            requestedPermission === "denied"
              ? t("notifications:messages.enableInSettings")
              : t("notifications:messages.confirmPermission"),
          severity: "info",
        })
        return
      }
      // Registering with the browser's push service can take tens of seconds:
      // say so while it runs, and bound it (one automatic retry, then fail).
      setPushConnectStatus("connecting")
      const registration = await resolveServiceWorkerRegistration()
      if (!isSameOwner()) return
      if (!registration) {
        notify({ text: t("notifications:messages.workerNotReady"), severity: "info" })
        return
      }
      // Never send topics implicitly: the server binds the endpoint to the
      // account's canonical preference, which may be an explicit opt-out.
      const subscription = await ensurePushSubscription({
        registration,
        requestPermission: false,
        owner: owner ?? undefined,
        droppedEndpoint: droppedEndpointRef.current,
        connect: {
          timeoutMs: PUSH_SUBSCRIBE_TIMEOUT_MS,
          onRetry: () => {
            if (isSameOwner()) {
              setPushConnectStatus("retrying")
            }
          },
        },
      })
      if (!isSameOwner()) return
      const permission = Notification.permission
      setNotificationPermission(permission)
      if (!subscription) {
        const text =
          permission === "denied"
            ? t("notifications:messages.enableInSettings")
            : permission === "default"
              ? t("notifications:messages.confirmPermission")
              : t("notifications:messages.subscriptionFailed")
        notify({ text, severity: permission === "granted" ? "error" : "info" })
        setPushSubscription(subscription)
        return
      }
      if (permission !== "granted") {
        notify({
          text: t("notifications:messages.enableInSettings"),
          severity: "info",
        })
        setPushSubscription(subscription)
        return
      }
      // The endpoint is bound now: reflect that before any topic update.
      droppedEndpointRef.current = undefined
      minTopicsUpdateCountRef.current =
        (queryClient.getQueryState(["notifications", "push-topics", owner])?.dataUpdateCount ?? 0) +
        1
      setPushSubscription(subscription)
      setPushConsent(true)
      const pendingTopics = pendingExplicitTopicsRef.current
      if (pendingTopics !== undefined) {
        try {
          await updatePushTopics(subscription.endpoint, pendingTopics)
          if (!isSameOwner()) return
          pendingExplicitTopicsRef.current = undefined
          setPendingTopicsOwner(null)
        } catch (error) {
          logError("Failed to update topics", error)
          if (!isSameOwner()) return
          invalidatePushQueries()
          notify({ text: t("notifications:messages.updateFailed"), severity: "error" })
          return
        }
      }
      invalidatePushQueries()
      notify({ text: t("notifications:messages.enabled"), severity: "success" })
    } catch (error) {
      logError("Failed to enable notifications", error)
      if (isSameOwner()) {
        notify({
          text:
            error instanceof PushSubscribeTimeoutError
              ? t("notifications:messages.connectTimeout")
              : t("notifications:messages.enableFailed"),
          severity: "error",
        })
      }
    } finally {
      if (actionEpochRef.current === op) {
        // Whatever the outcome, the optimistic value gives way to the real subscription state.
        setOptimisticEnabled(null)
        setPushConnectStatus("idle")
        setPushBusy(false)
        setPushInitializing(false)
      }
    }
  }, [confirmedUserId, invalidatePushQueries, notify, queryClient, sessionEpoch, t])

  const disableNotifications = useCallback(async () => {
    const owner = confirmedUserId
    const isSessionCurrent = captureSessionEpoch(sessionEpoch)
    const isSameOwner = () =>
      getConfirmedUserId(useAuthStore.getState()) === owner && isSessionCurrent()
    if (!isSameOwner()) return
    // Optimistic update: instantly show disabled
    setOptimisticEnabled(false)

    if (!isPushSupported()) {
      setPushSubscription(null)
      setPushConsent(false, { explicit: true })
      setOptimisticEnabled(null)
      return
    }
    const op = ++actionEpochRef.current
    setPushBusy(true)
    try {
      const registration = await resolveServiceWorkerRegistration()
      if (!isSameOwner()) return
      if (!registration) {
        // Without a service worker there is nothing to unsubscribe; the optimistic value is reset below.
        notify({ text: t("notifications:messages.workerUnavailable"), severity: "warning" })
        return
      }
      const subscription = await registration.pushManager.getSubscription()
      if (!isSameOwner()) return
      if (!subscription) {
        setPushSubscription(null)
        setPushConsent(false, { explicit: true })
        notify({ text: t("notifications:messages.disabled"), severity: "success" })
        invalidatePushQueries()
        return
      }
      const endpoint = subscription.endpoint
      let unsubscribed = false
      try {
        unsubscribed = await subscription.unsubscribe()
      } catch (error) {
        logError("Failed to unsubscribe push", error)
      }
      if (!isSameOwner()) return
      let serverDeleted = false
      if (endpoint) {
        try {
          await deleteSubscription(endpoint)
          serverDeleted = true
        } catch (error) {
          logWarning("Failed to delete push subscription on server", error)
        }
        if (!isSameOwner()) return
      }
      if (serverDeleted && !unsubscribed) {
        droppedEndpointRef.current = endpoint
        pushSubStorage.remove()
      }
      if (unsubscribed || serverDeleted) {
        setPushSubscription(null)
        setPushConsent(false, { explicit: true })
      }
      if (unsubscribed && (!endpoint || serverDeleted)) {
        notify({ text: t("notifications:messages.disabled"), severity: "success" })
      } else if (unsubscribed) {
        notify({ text: t("notifications:messages.disabledLocal"), severity: "warning" })
      } else {
        notify({ text: t("notifications:messages.disableFailed"), severity: "warning" })
      }
      invalidatePushQueries()
    } catch (error) {
      // On error, we might want to keep it disabled visually or revert?
      // Typically disabling is safer to assume success for UX.
      logError("Failed to disable notifications", error)
      if (isSameOwner()) {
        notify({ text: t("notifications:messages.disableFailed"), severity: "error" })
      }
    } finally {
      if (actionEpochRef.current === op) {
        setOptimisticEnabled(null)
        setPushBusy(false)
      }
    }
  }, [confirmedUserId, invalidatePushQueries, notify, sessionEpoch, t])

  // The render closure can lag a write that is still settling, so the intended
  // choice is read from a ref that every toggle updates synchronously.
  useEffect(() => {
    topicStateRef.current = topicState
  }, [topicState])

  const handleTopicToggle = useCallback(
    (key: NotificationTopicKey) => async (_: ChangeEvent<HTMLInputElement>, checked: boolean) => {
      if (pushBusy || !topicsReady) return
      const owner = confirmedUserId
      const isSessionCurrent = captureSessionEpoch(sessionEpoch)
      const isSameOwner = () =>
        getConfirmedUserId(useAuthStore.getState()) === owner && isSessionCurrent()
      if (!isSameOwner()) return
      const previousState = topicStateRef.current
      const nextState = { ...previousState, [key]: checked }
      const topicsToSend = NOTIFICATION_TOPIC_KEYS.filter((topic) => nextState[topic])
      topicStateRef.current = nextState
      setTopicState(nextState)
      if (!pushSubscription) {
        pendingExplicitTopicsRef.current = topicsToSend
        setPendingTopicsOwner(confirmedUserId)
        return
      }
      pendingExplicitTopicsRef.current = undefined
      setPendingTopicsOwner(null)
      const writeScope = sessionScopeRef.current
      pendingTopicWritesRef.current += 1
      setTopicWriteCount(pendingTopicWritesRef.current)
      // Writes run one at a time in toggle order, so the server settles on the
      // last choice. Each write cancels any refetch that started before it.
      const write = topicWriteTailRef.current.then(async () => {
        if (!isSameOwner()) return
        await queryClient.cancelQueries({ queryKey: ["notifications", "push-topics"] })
        if (!isSameOwner()) return
        // PATCH, not POST: an empty list must mean "opt out of everything".
        await updatePushTopics(pushSubscription.endpoint, topicsToSend)
      })
      topicWriteTailRef.current = write.catch(() => undefined)
      try {
        await write
        if (!isSameOwner()) return
        const label = topicLabels[key]
        notify({
          text: checked
            ? t("notifications:messages.topicEnabled", { label })
            : t("notifications:messages.topicDisabled", { label }),
          severity: "success",
        })
      } catch (error) {
        logError("Failed to update topics", error)
        if (!isSameOwner()) return
        if (topicStateRef.current === nextState) {
          topicStateRef.current = previousState
          setTopicState(previousState)
        }
        notify({ text: t("notifications:messages.updateFailed"), severity: "error" })
      } finally {
        if (sessionScopeRef.current === writeScope) {
          pendingTopicWritesRef.current -= 1
          setTopicWriteCount(pendingTopicWritesRef.current)
        }
        if (isSameOwner()) invalidatePushQueries()
      }
    },
    [
      confirmedUserId,
      invalidatePushQueries,
      pushBusy,
      pushSubscription,
      queryClient,
      sessionEpoch,
      topicsReady,
      notify,
      t,
      topicLabels,
    ]
  )

  useEffect(() => {
    let cancelled = false
    let removeListener: (() => void) | undefined

    if (typeof navigator !== "undefined" && navigator.permissions?.query) {
      navigator.permissions
        .query({ name: "notifications" as PermissionName })
        .then((status: PermissionStatus) => {
          if (cancelled) return
          const handler = () => {
            if (cancelled) return
            const state = status.state
            if (state === "prompt") {
              // Do not downgrade an explicit Notification.permission === "denied"
              // when Permissions API reports "prompt" (e.g. cleared browser grants
              // with a stubbed or lagging Notification global).
              setNotificationPermission(
                typeof Notification !== "undefined" && Notification.permission === "denied"
                  ? "denied"
                  : "default"
              )
            } else {
              setNotificationPermission(state as NotificationPermission)
            }
          }
          handler()
          if (typeof status.addEventListener === "function") {
            status.addEventListener("change", handler)
            removeListener = () => {
              try {
                status.removeEventListener("change", handler)
              } catch {
                // ignore
              }
            }
          } else {
            const statusWithOnChange = status as PermissionStatus & {
              onchange?: (() => void) | null
            }
            statusWithOnChange.onchange = handler
            removeListener = () => {
              if (statusWithOnChange.onchange === handler) {
                statusWithOnChange.onchange = null
              }
            }
          }
        })
        .catch(() => {})
    }

    return () => {
      cancelled = true
      removeListener?.()
    }
  }, [])

  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])

  useEffect(() => {
    sessionScopeRef.current += 1
    actionEpochRef.current += 1
    pendingTopicWritesRef.current = 0
    topicWriteTailRef.current = Promise.resolve()
    // A topic choice belongs to the account that made it.
    pendingExplicitTopicsRef.current = undefined
    droppedEndpointRef.current = undefined
    minTopicsUpdateCountRef.current = 0
    setTopicWriteCount(0)
    setOptimisticEnabled(null)
    setPushBusy(false)
    setPushConnectStatus("idle")
    setPushSubscription(null)
    setPendingTopicsOwner(null)
    setAppliedTopicSource(null)
  }, [confirmedUserId, sessionEpoch, sessionGeneration])

  useEffect(() => {
    let active = true
    // A newer device can take this one's place on the server: push is then off here.
    const dropIfReplaced = async (subscription: PushSubscription | null | undefined) => {
      if (!subscription) return
      // A topic write cancels the request under way, and the query then returns
      // what it held before: an answer older than the question says nothing.
      const askedAt = Date.now()
      const { data, dataUpdatedAt, isError } = await refetchTopics({ cancelRefetch: false })
      if (!active) return
      const registered = data?.device_fingerprints
      if (isError || !registered || dataUpdatedAt < askedAt) return
      const fingerprint = await endpointFingerprint(subscription.endpoint)
      if (!active || registered.includes(fingerprint)) return
      droppedEndpointRef.current = subscription.endpoint
      // Only the subscription that was asked about: the user may have made a new one since.
      setPushSubscription((current) => (current === subscription ? null : current))
    }
    const detectSubscription = async () => {
      try {
        const supported = isPushSupported()
        setPushSupported(supported)
        if (!supported) {
          setPushSubscription(null)
          return
        }
        setPushInitializing(true)
        // Read-only: mounting preferences never writes to the server, and a
        // browser endpoint enabled by another account is not this user's.
        const subscription = await getOwnedPushSubscription(confirmedUserId)
        if (!active) return
        if (subscription) {
          minTopicsUpdateCountRef.current =
            (queryClient.getQueryState(["notifications", "push-topics", confirmedUserId])
              ?.dataUpdateCount ?? 0) + 1
        }
        setPushSubscription(subscription)
        return subscription
      } catch (error) {
        if (active) {
          logWarning(tRef.current("notifications:messages.detectFailed"), error)
        }
      } finally {
        if (active) setPushInitializing(false)
      }
    }
    // The switch is usable at once; the server's answer may still turn it off.
    void detectSubscription().then(dropIfReplaced)
    return () => {
      active = false
    }
  }, [confirmedUserId, queryClient, refetchTopics, sessionEpoch, sessionGeneration])

  const registeredFingerprints = serverTopics?.device_fingerprints
  const topicsUpdateCount =
    queryClient.getQueryState(["notifications", "push-topics", confirmedUserId])?.dataUpdateCount ??
    0
  const topicsFetching = pushTopicsQuery.isFetching
  const topicsQueryError = pushTopicsQuery.isError

  useEffect(() => {
    if (
      pushBusy ||
      topicsFetching ||
      !pushSubscription ||
      !registeredFingerprints ||
      topicsQueryError ||
      topicsUpdateCount < minTopicsUpdateCountRef.current
    ) {
      return
    }
    let active = true
    const checkReplacement = async () => {
      try {
        const fingerprint = await endpointFingerprint(pushSubscription.endpoint)
        if (!active || registeredFingerprints.includes(fingerprint)) return
        droppedEndpointRef.current = pushSubscription.endpoint
        setPushSubscription((current) => (current === pushSubscription ? null : current))
      } catch (error) {
        if (active) {
          logWarning(tRef.current("notifications:messages.detectFailed"), error)
        }
      }
    }
    void checkReplacement()
    return () => {
      active = false
    }
  }, [
    pushBusy,
    topicsFetching,
    pushSubscription,
    registeredFingerprints,
    topicsQueryError,
    topicsUpdateCount,
  ])

  return {
    topicKeys: NOTIFICATION_TOPIC_KEYS,
    topicLabels,
    topicState,
    topicsReady,
    topicsError: pushTopicsQuery.isError && !knownWhileUnreachable,
    topicsFetching: pushTopicsQuery.isFetching,
    refetchTopics,
    pushSupported,
    notificationPermission,
    notificationsEnabled,
    pushBusy: pushBusy || topicWriteCount > 0,
    pushConnectStatus,
    pushInitializing,
    permissionText,
    enableNotifications,
    disableNotifications,
    handleTopicToggle,
  }
}
