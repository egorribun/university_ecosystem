/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope

import {
  buildNotificationDetails,
  DEFAULT_ICON,
  getDefaultNotificationBody,
  getDefaultNotificationTitle,
  parsePushEventData,
} from "@/push/notification-helpers"
import { resolveNotificationDeepLink, resolveOptionalSameOriginUrl } from "@/notifications/contract"
import { sanitizeReportPayload, storePendingNavigation, storePendingReport } from "./offline"
import { requestReplayCredentials } from "./replayCredentials"
import {
  PUSH_NOTIFICATION_MESSAGE_TYPE,
  PUSH_SUBSCRIPTION_CHANGED_MESSAGE_TYPE,
} from "@/constants/serviceWorkerMessages"

const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RECIPIENT_CHECK_TIMEOUT_MS = 2_000
/** One tag for every neutral notice: a new one takes the place of the last. */
const NEUTRAL_NOTICE_TAG = "ue-neutral-notice"

type NativeNotificationDecision = "deliver" | "suppress" | "generic" | "signed-out"

/** Sections whose addresses name no chat and no person. */
const IMPERSONAL_SECTIONS = ["/dashboard", "/schedule", "/news", "/events", "/activity", "/map"]

/**
 * Where a click on the notice about an ended sign-in leads. The app asks a
 * signed-out visitor to sign in and then returns to this page, so anything
 * that could name a chat or a person becomes the start page.
 */
function pageAfterSignIn(value: unknown): string {
  const resolved = resolveOptionalSameOriginUrl(value, self.location.origin)
  const path = resolved ? new URL(resolved).pathname : ""
  return IMPERSONAL_SECTIONS.some((section) => path === section || path.startsWith(`${section}/`))
    ? path
    : "/dashboard"
}

async function checkNativeNotificationRecipient(
  recipientUserId: unknown
): Promise<NativeNotificationDecision> {
  if (typeof recipientUserId !== "string" || !USER_ID_PATTERN.test(recipientUserId)) {
    return "suppress"
  }
  if (self.navigator.onLine === false) return "generic"

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), RECIPIENT_CHECK_TIMEOUT_MS)
  try {
    const response = await fetch(new URL("/api/v1/users/me", self.location.origin), {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "application/json", "Cache-Control": "no-store" },
      signal: controller.signal,
    })
    if (response.status === 401 || response.status === 403) return "signed-out"
    if (!response.ok) return "generic"

    const profile: unknown = await response.json()
    if (
      !profile ||
      typeof profile !== "object" ||
      !("id" in profile) ||
      typeof profile.id !== "string" ||
      !USER_ID_PATTERN.test(profile.id)
    ) {
      return "generic"
    }
    return profile.id === recipientUserId ? "deliver" : "suppress"
  } catch {
    return "generic"
  } finally {
    clearTimeout(timeout)
  }
}

function buildGenericNotification(url = "/", silent = false) {
  return {
    title: getDefaultNotificationTitle(),
    options: {
      body: getDefaultNotificationBody(),
      icon: DEFAULT_ICON,
      badge: DEFAULT_ICON,
      tag: NEUTRAL_NOTICE_TAG,
      // The same sentence does not alert a second time while it is still shown.
      renotify: false,
      ...(silent ? { silent: true, vibrate: [] } : {}),
      data: { url },
    },
  }
}

/**
 * Posts a click report with the window-issued CSRF token. Only a 2xx response counts as
 * delivered; anything else is queued for replay under the same session rules.
 */
async function postReport(
  reportUrl: string,
  payload: unknown,
  csrfToken: string
): Promise<boolean> {
  try {
    const response = await fetch(reportUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
      body: JSON.stringify(payload),
      keepalive: true,
    })
    return response.ok && !response.redirected
  } catch (_err) {
    return false
  }
}

/**
 * Sends a minimal refresh hint to every open window after a targeted push has
 * been confirmed for the signed-in account. A closing window must not prevent
 * sibling windows from refreshing.
 */
async function notifyOpenPages(notificationId: unknown, recipientUserId: string): Promise<void> {
  if (typeof notificationId !== "string") return
  const trimmedId = notificationId.trim()
  if (!trimmedId) return

  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  const message = {
    type: PUSH_NOTIFICATION_MESSAGE_TYPE,
    notificationId: trimmedId,
    recipientUserId,
  }
  for (const client of windows) {
    try {
      client.postMessage(message)
    } catch {
      // A closing window must not block refreshing sibling windows.
    }
  }
}

/**
 * Initialize Push Notification handlers.
 */
export function initPushHandlers() {
  self.addEventListener("pushsubscriptionchange", (event: Event) => {
    const notifyWindows = async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
      await Promise.allSettled(
        windows.map(async (client) => {
          client.postMessage({ type: PUSH_SUBSCRIPTION_CHANGED_MESSAGE_TYPE })
        })
      )
    }
    ;(event as ExtendableEvent).waitUntil(notifyWindows())
  })

  self.addEventListener("push", (event: PushEvent) => {
    const payload = parsePushEventData(event.data)
    const { title, options, data: notificationData } = buildNotificationDetails(payload)

    const handlePush = async () => {
      const hasRecipientBoundMetadata =
        (payload.data?.type !== undefined && payload.data.type !== "default") ||
        "recipientUserId" in notificationData ||
        typeof notificationData.notificationId === "string" ||
        "announcementKey" in notificationData

      if (hasRecipientBoundMetadata) {
        const decision = await checkNativeNotificationRecipient(notificationData.recipientUserId)
        if (decision === "suppress") return
        if (decision !== "deliver") {
          // Neutral on purpose: nothing from the message is shown.
          const fallback = buildGenericNotification(
            decision === "signed-out" ? pageAfterSignIn(notificationData.url) : undefined,
            Boolean(options.silent || notificationData.dnd_suppressed)
          )
          await self.registration.showNotification(fallback.title, fallback.options)
          return
        }
        await self.registration.showNotification(title, options)
        await notifyOpenPages(
          notificationData.notificationId,
          String(notificationData.recipientUserId)
        )
      } else {
        await self.registration.showNotification(title, options)
      }
    }

    event.waitUntil(handlePush())
  })

  self.addEventListener("notificationclick", (event: NotificationEvent) => {
    event.notification.close()

    const clickData = event.notification.data
    const actionKey = typeof event.action === "string" ? event.action.trim() : ""
    const rawActionUrls = clickData?.actionUrls
    const actionUrl =
      actionKey &&
      // `Object.prototype` owns `__proto__` itself, so only `prototype` needs its own check.
      actionKey !== "prototype" &&
      !Object.hasOwn(Object.prototype, actionKey) &&
      rawActionUrls &&
      typeof rawActionUrls === "object" &&
      !Array.isArray(rawActionUrls) &&
      Object.hasOwn(rawActionUrls, actionKey)
        ? (rawActionUrls as Record<string, unknown>)[actionKey]
        : undefined
    const targetUrl =
      resolveOptionalSameOriginUrl(actionUrl, self.location.origin) ?? clickData?.url
    const absoluteUrl = resolveNotificationDeepLink(targetUrl, self.location.origin)

    const handleNavigationAndReporting = async () => {
      // Requested before navigation so a window that is focused below can also answer.
      const replayCredentials = clickData ? requestReplayCredentials() : Promise.resolve(null)
      let navigated = false
      try {
        const clientList = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        })
        for (const client of clientList) {
          if ("url" in client && client.url === absoluteUrl && "focus" in client) {
            await (client as WindowClient).focus()
            navigated = true
            break
          }
        }
        if (!navigated && self.clients.openWindow) {
          const client = await self.clients.openWindow(absoluteUrl)
          if (client) {
            navigated = true
          }
        }
      } catch (_err) {
        // Navigation failed
      }

      // Records created here are bound to the session that answered, or left unbound.
      const credentials = await replayCredentials
      const sessionNonce = credentials?.sessionNonce ?? null

      if (clickData?.reportUrl) {
        const absoluteReportUrl = resolveOptionalSameOriginUrl(
          clickData.reportUrl,
          self.location.origin
        )
        if (!absoluteReportUrl) {
          if (!navigated) {
            await storePendingNavigation({ url: absoluteUrl, timestamp: Date.now(), sessionNonce })
          }
          return
        }
        const rawPayload = clickData.reportPayload || {}
        const sanitized = sanitizeReportPayload(rawPayload)
        const payload =
          typeof sanitized === "object" && !Array.isArray(sanitized)
            ? { ...sanitized, notificationId: clickData.notificationId }
            : { notificationId: clickData.notificationId }

        const isOnline = self.navigator.onLine !== false

        if (isOnline) {
          // Without a window-issued token the POST would be refused, so it is queued instead.
          const delivered = credentials
            ? await postReport(absoluteReportUrl, payload, credentials.csrfToken)
            : false
          if (!delivered) {
            if (!navigated) {
              await storePendingNavigation({
                url: absoluteUrl,
                timestamp: Date.now(),
                sessionNonce,
              })
            }
            await storePendingReport({
              url: absoluteUrl,
              reportUrl: absoluteReportUrl,
              timestamp: Date.now(),
              payload,
              sessionNonce,
            })
            return
          }
          if (!navigated) {
            await storePendingNavigation({ url: absoluteUrl, timestamp: Date.now(), sessionNonce })
          }
        } else {
          await storePendingNavigation({ url: absoluteUrl, timestamp: Date.now(), sessionNonce })
          await storePendingReport({
            url: absoluteUrl,
            reportUrl: absoluteReportUrl,
            timestamp: Date.now(),
            payload,
            sessionNonce,
          })
        }
      } else if (!navigated) {
        await storePendingNavigation({ url: absoluteUrl, timestamp: Date.now(), sessionNonce })
      }
    }

    event.waitUntil(handleNavigationAndReporting())
  })
}
