export const CANONICAL_NOTIFICATION_TOPICS = [
  "news.published",
  "schedule.changed",
  "events.published",
  "chat.message.created",
  "system.release",
] as const

export type NotificationTopic = (typeof CANONICAL_NOTIFICATION_TOPICS)[number]

const TOPIC_SET = new Set<string>(CANONICAL_NOTIFICATION_TOPICS)

const LEGACY_TOPIC_ALIASES: Readonly<Record<string, NotificationTopic>> = {
  news: "news.published",
  schedule: "schedule.changed",
  events: "events.published",
  chat: "chat.message.created",
  system: "system.release",
}

export const NOTIFICATION_TOPIC_LABEL_KEYS: Readonly<Record<NotificationTopic, string>> = {
  "news.published": "newsPublished",
  "schedule.changed": "scheduleChanged",
  "events.published": "eventsPublished",
  "chat.message.created": "chatMessageCreated",
  "system.release": "systemRelease",
}

export function normalizeNotificationTopic(value: unknown): NotificationTopic | null {
  if (typeof value !== "string") return null
  const normalized = value.trim().toLowerCase()
  if (!normalized) return null
  const migrated = LEGACY_TOPIC_ALIASES[normalized] ?? normalized
  return TOPIC_SET.has(migrated) ? (migrated as NotificationTopic) : null
}

export function normalizeNotificationTopics(values: unknown): NotificationTopic[] {
  if (!Array.isArray(values)) return []
  const result: NotificationTopic[] = []
  const seen = new Set<NotificationTopic>()
  for (const value of values) {
    const topic = normalizeNotificationTopic(value)
    if (topic && !seen.has(topic)) {
      seen.add(topic)
      result.push(topic)
    }
  }
  return result
}

export function resolveNotificationDeepLink(value: unknown, origin: string): string {
  const fallback = new URL("/", origin).toString()
  return resolveOptionalSameOriginUrl(value, origin) ?? fallback
}

const ENCODED_CONTROL_CHAR_PATTERN = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu
const ENCODED_LEADING_SLASH_OR_BACKSLASH_PATTERN = /^\/%(?:2f|5c|25(?:2f|5c))/iu

function hasUnsafeUrlChars(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127 || character === "\\"
  })
}

export function resolveOptionalSameOriginUrl(value: unknown, origin: string): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || hasUnsafeUrlChars(trimmed) || ENCODED_CONTROL_CHAR_PATTERN.test(trimmed)) {
    return null
  }
  try {
    const baseOrigin = new URL(origin)
    const resolved = new URL(trimmed, baseOrigin)
    if (
      resolved.origin !== baseOrigin.origin ||
      !["http:", "https:"].includes(resolved.protocol) ||
      resolved.username ||
      resolved.password ||
      resolved.pathname.startsWith("//") ||
      ENCODED_LEADING_SLASH_OR_BACKSLASH_PATTERN.test(resolved.pathname)
    ) {
      return null
    }
    return resolved.toString()
  } catch {
    return null
  }
}

export function resolveNotificationAppPath(value: unknown): string | undefined {
  const sentinelOrigin = "https://notification.invalid"
  const resolved = resolveOptionalSameOriginUrl(value, sentinelOrigin)
  if (!resolved) return undefined
  const parsed = new URL(resolved)
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}
