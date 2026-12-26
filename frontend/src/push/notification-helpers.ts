import { resolveOptionalSameOriginUrl } from "@/notifications/contract"

const fallbackNotifications = {
  en: {
    defaultTitle: "University Ecosystem",
    defaultBody: "You have a new notification.",
  },
  ru: {
    defaultTitle: "Новое уведомление",
    defaultBody: "У вас есть новое уведомление.",
  },
}

const getDetectedLanguage = (): "en" | "ru" => {
  if (typeof navigator !== "undefined") {
    const lang = navigator.language.toLowerCase().split("-")[0]
    if (lang === "ru") return "ru"
  }
  return "en"
}

const translateNotification = (key: "defaultTitle" | "defaultBody") => {
  const lang = getDetectedLanguage()
  return fallbackNotifications[lang][key]
}

export type NotificationData = {
  url?: string
  actionUrls?: Record<string, string>
  reportUrl?: string
  reportPayload?: unknown
  // Allow arbitrary additional payload data from the server.
  [key: string]: unknown
}

export type NotificationActionPayload = {
  action: string
  title: string
  icon?: string
  url?: string
}

type NotificationActionOption = {
  action: string
  title: string
  icon?: string
}

export type PushPayload = {
  title?: string
  body?: string
  icon?: string
  badge?: string
  tag?: string
  url?: string
  data?: Record<string, unknown>
  renotify?: boolean
  requireInteraction?: boolean
  silent?: boolean
  timestamp?: number
  vibrate?: number[]
  actions?: NotificationActionPayload[]
}

export const DEFAULT_ICON = "/maskable-icon-192.png"

export const getDefaultNotificationTitle = () => translateNotification("defaultTitle")

export const getDefaultNotificationBody = () => translateNotification("defaultBody")

export type ExtendedNotificationOptions = NotificationOptions & {
  renotify?: boolean
  timestamp?: number
  vibrate?: number[]
  actions?: NotificationActionOption[]
}

// Notification options the backend sends nested under `options`
// (app/services/webpush.py builds {title, options, data}, mirroring
// showNotification(title, options)).
const NESTED_OPTION_KEYS = [
  "body",
  "icon",
  "badge",
  "tag",
  "renotify",
  "requireInteraction",
  "silent",
  "timestamp",
  "vibrate",
  "actions",
] as const

/**
 * Accept both the backend's canonical `{title, options, data}` payload and the
 * flat form. Nested options fill only fields the flat form does not set, so the
 * persisted notification id (`options.tag`), body, actions and the quiet-hours
 * `silent` flag survive into showNotification.
 */
function normalizePushPayload(parsed: Record<string, unknown>): PushPayload {
  const { options, ...rest } = parsed
  const payload: Record<string, unknown> = { ...rest }
  if (options && typeof options === "object" && !Array.isArray(options)) {
    const nested = options as Record<string, unknown>
    for (const key of NESTED_OPTION_KEYS) {
      if (payload[key] === undefined && nested[key] !== undefined) {
        payload[key] = nested[key]
      }
    }
  }
  return payload as PushPayload
}

export function parsePushEventData(
  data: { json: () => unknown; text: () => string } | null | undefined
): PushPayload {
  if (!data) {
    return {}
  }

  try {
    const parsed = data.json()
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return normalizePushPayload(parsed as Record<string, unknown>)
    }
    return {}
  } catch (_error) {
    // logError("Failed to parse push event data as JSON", _error) // Assuming logError is defined elsewhere
    try {
      const _text = data.text()
      if (!_text) return {}
      return { body: _text }
    } catch {
      return {}
    }
  }
}

const getNotificationOrigin = (): string =>
  typeof self !== "undefined" && self.location?.origin
    ? self.location.origin
    : "https://notification.invalid"

// `Object.prototype` owns `__proto__` itself, so only `prototype` needs its own check.
const isSafeActionKey = (key: string): boolean =>
  key !== "prototype" && !Object.hasOwn(Object.prototype, key)

const sanitizeNotificationUrlValue = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return resolveOptionalSameOriginUrl(trimmed, getNotificationOrigin()) ? trimmed : undefined
}

export function buildNotificationDetails(payload: PushPayload): {
  title: string
  options: ExtendedNotificationOptions
  data: NotificationData
  payloadType?: string
} {
  const rawData =
    payload.data && typeof payload.data === "object"
      ? (payload.data as Record<string, unknown>)
      : undefined

  const rawTitle = typeof payload.title === "string" ? payload.title.trim() : ""
  const title = rawTitle || getDefaultNotificationTitle()

  const { actionUrls: rawActionUrlsValue, ...restRawData } = rawData ?? {}
  const rawActionUrls =
    rawActionUrlsValue &&
    typeof rawActionUrlsValue === "object" &&
    !Array.isArray(rawActionUrlsValue)
      ? rawActionUrlsValue
      : undefined
  const safeDataUrl = sanitizeNotificationUrlValue(rawData?.url)
  const safePayloadUrl = sanitizeNotificationUrlValue(payload.url)
  const data: NotificationData = {
    ...restRawData,
    url: safeDataUrl || safePayloadUrl || "/",
  }

  const rawBody = typeof payload.body === "string" ? payload.body.trim() : ""
  const body = rawBody || getDefaultNotificationBody()

  const safeIcon = sanitizeNotificationUrlValue(payload.icon)
  const safeBadge = sanitizeNotificationUrlValue(payload.badge)

  const options: ExtendedNotificationOptions = {
    body,
    icon: safeIcon ?? DEFAULT_ICON,
    badge: safeBadge ?? safeIcon ?? DEFAULT_ICON,
    tag: payload.tag,
    data,
    requireInteraction: payload.requireInteraction,
    silent: payload.silent,
  }

  if (payload.renotify !== undefined) {
    options.renotify = payload.renotify
  }

  if (payload.timestamp !== undefined) {
    options.timestamp = payload.timestamp
  }

  if (payload.vibrate) {
    options.vibrate = payload.vibrate
  }

  if (payload.actions?.length) {
    const actionUrls: Record<string, string> = Object.create(null) as Record<string, string>
    const validActions: NotificationActionOption[] = []
    for (const action of payload.actions) {
      if (!action || typeof action !== "object") continue
      const key = typeof action.action === "string" ? action.action.trim() : ""
      const actionTitle = typeof action.title === "string" ? action.title.trim() : ""
      if (!key || !actionTitle || !isSafeActionKey(key)) continue
      const entry: NotificationActionOption = { action: key, title: actionTitle }
      const safeActionIcon = sanitizeNotificationUrlValue(action.icon)
      if (safeActionIcon) {
        entry.icon = safeActionIcon
      }
      validActions.push(entry)
      const safeActionUrl =
        sanitizeNotificationUrlValue(action.url) ??
        (rawActionUrls
          ? sanitizeNotificationUrlValue(Object.getOwnPropertyDescriptor(rawActionUrls, key)?.value)
          : undefined)
      if (safeActionUrl) {
        actionUrls[key] = safeActionUrl
      }
    }
    if (validActions.length) {
      options.actions = validActions
      if (Object.keys(actionUrls).length) {
        data.actionUrls = actionUrls
      }
    }
  }

  const payloadType = (() => {
    const rawType = rawData && typeof rawData.type === "string" ? rawData.type.trim() : undefined
    return rawType || undefined
  })()

  return { title, options, data, payloadType }
}
