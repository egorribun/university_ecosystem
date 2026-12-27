import * as v from "valibot"
import { isAxiosError } from "axios"
import "@/api/client"
import type { ApiRequestConfig } from "@/api/client"

import {
  adminGetUserTopicsApiV1PushAdminTopicsUserIdGet,
  announcePlatformReleaseApiV1PushAdminReleasesPost,
  adminUpdateUserTopicsApiV1PushAdminTopicsUserIdPut,
  checkScheduleAndGenerateApiV1NotificationsCheckSchedulePost,
  clearNotificationsApiV1NotificationsDelete,
  unsubscribeApiV1PushUnsubscribePost,
  getPushTopicsApiV1PushTopicsGet,
  getVapidPublicKeyApiV1PushVapidPublicKeyGet,
  listNotificationsApiV1NotificationsGet,
  meApiV1UsersMeGet,
  markAllReadApiV1NotificationsReadAllPost,
  markReadSingleApiV1NotificationsNotifIdReadPatch,
  listNotificationDeadLetters,
  purgeNotificationDeadLetters,
  retryNotificationDeadLetters,
  subscribeApiV1PushSubscribePost,
  sendTestApiV1PushTestPost,
  updateSubscriptionTopicsApiV1PushSubscribeTopicsPatch,
} from "@/api/generated"
import type {
  AdminUserTopicsResponse,
  PushSubscriptionResponse,
  PushTopicsResponse,
  SendTestNotificationResponse,
} from "@/types/notifications"
import { ensureValidResponse } from "./validation"

/** Schema for normalized notification records returned by the API. */
const notificationSchema = v.object({
  id: v.pipe(v.string(), v.uuid()),
  title: v.string(),
  body: v.optional(v.nullable(v.string())),
  title_en: v.optional(v.nullable(v.string())),
  body_en: v.optional(v.nullable(v.string())),
  type: v.optional(v.nullable(v.string())),
  url: v.optional(v.nullable(v.string())),
  topic: v.optional(v.nullable(v.string())),
  metadata: v.optional(v.record(v.string(), v.unknown())),
  created_at: v.string(),
  read: v.boolean(),
  read_at: v.optional(v.nullable(v.string())),
})

const notificationsListSchema = v.object({
  items: v.array(notificationSchema),
  unread_count: v.number(),
  has_more: v.boolean(),
  next_cursor: v.optional(v.nullable(v.string())),
})

const deadLetterJobSchema = v.object({
  id: v.string(),
  kind: v.string(),
  record_id: v.string(),
  locale: v.optional(v.nullable(v.string())),
  enqueued_at: v.string(),
  claimed_at: v.optional(v.nullable(v.string())),
  attempts: v.pipe(v.number(), v.integer()),
  last_error: v.optional(v.nullable(v.string())),
  next_retry_at: v.optional(v.nullable(v.string())),
})

const deadLetterListSchema = v.object({
  items: v.array(deadLetterJobSchema),
  total: v.pipe(v.number(), v.integer()),
})

const RELEASE_CORE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/u
const RELEASE_PRERELEASE = /^[0-9A-Za-z][0-9A-Za-z.-]{0,31}$/u

/**
 * Mirrors the backend RELEASE_VERSION_PATTERN: a semantic version with an
 * optional pre-release suffix and no build metadata.
 */
export const isReleaseVersion = (value: string): boolean => {
  if (value.length > 48) return false
  const separator = value.indexOf("-")
  if (separator === -1) return RELEASE_CORE.test(value)
  return (
    RELEASE_CORE.test(value.slice(0, separator)) &&
    RELEASE_PRERELEASE.test(value.slice(separator + 1))
  )
}

const releaseAnnouncementSchema = v.object({
  version: v.string(),
  created: v.pipe(v.number(), v.integer(), v.minValue(0)),
  already_announced: v.boolean(),
})

export type ReleaseAnnouncementResult = v.InferOutput<typeof releaseAnnouncementSchema>

export type NotificationEntry = v.InferOutput<typeof notificationSchema>
export type NotificationsListResult = v.InferOutput<typeof notificationsListSchema>

export const fetchNotificationsList = async (params?: {
  cursor?: string | null
  limit?: number
}) => {
  const response = await listNotificationsApiV1NotificationsGet({
    query: {
      cursor: params?.cursor ?? undefined,
      limit: params?.limit,
    },
    throwOnError: true,
  })
  return ensureValidResponse(notificationsListSchema, response.data, "GET /api/v1/notifications")
}

export const markNotificationRead = (notificationId: string) =>
  markReadSingleApiV1NotificationsNotifIdReadPatch({
    path: { notif_id: notificationId },
    throwOnError: true,
  })

export const markAllNotificationsRead = () =>
  markAllReadApiV1NotificationsReadAllPost({ throwOnError: true })

export const clearNotifications = () =>
  clearNotificationsApiV1NotificationsDelete({ throwOnError: true })

export const checkSchedule = async (lookaheadMinutes: number = 15) => {
  // The bell asks for this check at mount, in case the background worker is
  // idle, and nobody waits for the answer. A 429 holds back this request only;
  // a client-wide pause would also hold back the page the user is opening.
  const background: Pick<ApiRequestConfig, "backgroundRequest"> = { backgroundRequest: true }
  const result = await checkScheduleAndGenerateApiV1NotificationsCheckSchedulePost({
    query: { lookahead_minutes: lookaheadMinutes },
    ...background,
  })
  if (result.error) throw result.error
  return result
}

export const fetchDeadLetterQueue = async (
  params?: { limit?: number; offset?: number },
  signal?: AbortSignal
) => {
  await import("@/api/client")
  const response = await listNotificationDeadLetters({
    query: params,
    signal,
    throwOnError: true,
  })
  return ensureValidResponse(
    deadLetterListSchema,
    response.data,
    "GET /api/v1/notifications/admin/dead-letter"
  )
}

export const retryDeadLetterJobs = async (jobIds: string[]) => {
  await import("@/api/client")
  return retryNotificationDeadLetters({
    body: { job_ids: jobIds },
    throwOnError: true,
  })
}

export const announcePlatformRelease = async (input: {
  version: string
  notesRu?: string
  notesEn?: string
}): Promise<ReleaseAnnouncementResult> => {
  await import("@/api/client")
  const notesRu = input.notesRu?.trim()
  const notesEn = input.notesEn?.trim()
  const response = await announcePlatformReleaseApiV1PushAdminReleasesPost({
    body: {
      version: input.version,
      ...(notesRu ? { notes_ru: notesRu } : {}),
      ...(notesEn ? { notes_en: notesEn } : {}),
    },
    throwOnError: true,
  })
  return ensureValidResponse(
    releaseAnnouncementSchema,
    response.data,
    "POST /api/v1/push/admin/releases"
  )
}

export const purgeDeadLetterJobs = async (jobIds: string[]) => {
  await import("@/api/client")
  return purgeNotificationDeadLetters({
    body: { job_ids: jobIds },
    throwOnError: true,
  })
}

/**
 * Axios errors retain request config, including the endpoint and Web Push
 * keys. Preserve only the status needed by the bounded retry policy; callers
 * may send this error to both console and remote telemetry.
 */
function sanitizePushRequestError(error: unknown): Error {
  const status = isAxiosError(error) ? error.response?.status : undefined
  const safeError = new Error("Push subscription request failed")
  safeError.name = "PushSubscriptionPersistenceError"
  if (status !== undefined) {
    Object.assign(safeError, { response: { status } })
  }
  return safeError
}

export async function saveSubscription(
  sub: PushSubscriptionJSON,
  topics?: string[]
): Promise<PushSubscriptionResponse> {
  const endpoint = sub.endpoint?.trim()
  const p256dh = sub.keys?.p256dh?.trim()
  const auth = sub.keys?.auth?.trim()
  if (!endpoint || !p256dh || !auth) {
    throw new Error("Invalid push subscription payload")
  }

  const userAgent =
    typeof navigator !== "undefined" && navigator.userAgent ? navigator.userAgent : undefined

  const payload = {
    endpoint,
    keys: { p256dh, auth },
    user_agent: userAgent,
    ...(Array.isArray(topics) ? { topics } : {}),
  }
  let data: PushSubscriptionResponse | undefined
  try {
    const response = await subscribeApiV1PushSubscribePost({ body: payload, throwOnError: true })
    data = response.data
  } catch (error) {
    throw sanitizePushRequestError(error)
  }
  if (!data) {
    throw new Error("Failed to save subscription")
  }
  return data
}

/**
 * Explicit topic preference update for this endpoint (ADR-041). Unlike
 * POST /push/subscribe, an empty list here is an explicit opt-out of every
 * topic; the server mirrors the preference to all of the user's endpoints.
 */
export async function updatePushTopics(endpoint: string, topics: string[]): Promise<void> {
  try {
    await updateSubscriptionTopicsApiV1PushSubscribeTopicsPatch({
      body: { endpoint, topics },
      throwOnError: true,
    })
  } catch (error) {
    throw sanitizePushRequestError(error)
  }
}

export async function deleteSubscription(endpoint: string): Promise<void> {
  try {
    // A silently failed unbind would leave this endpoint delivering another
    // account's notifications, so callers must see the failure.
    await unsubscribeApiV1PushUnsubscribePost({ body: { endpoint }, throwOnError: true })
  } catch (error) {
    throw sanitizePushRequestError(error)
  }
}

/** Id of the account that owns the current session cookie (GET /users/me). */
export async function fetchSessionUserId(): Promise<string> {
  const { data } = await meApiV1UsersMeGet({ throwOnError: true })
  return String(data.id)
}

export async function sendTest(): Promise<SendTestNotificationResponse> {
  const { data } = await sendTestApiV1PushTestPost({ throwOnError: true })
  if (!data) {
    throw new Error("Failed to send test notification")
  }
  return data
}

export async function getVapidPublicKey(): Promise<string | null> {
  const { data } = await getVapidPublicKeyApiV1PushVapidPublicKeyGet({ throwOnError: true })
  const schema = v.object({ publicKey: v.optional(v.nullable(v.string())) })
  const parsed = ensureValidResponse(schema, data, "GET /api/v1/push/vapid-public-key")
  const normalized = parsed.publicKey?.trim()
  return normalized || null
}

const pushTopicsSchema = v.object({
  allowed: v.array(v.pipe(v.string(), v.trim(), v.minLength(1))),
  topics: v.optional(v.array(v.pipe(v.string(), v.trim())), []),
  has_preferences: v.optional(v.boolean()),
  updated_at: v.optional(v.nullable(v.string())),
  device_fingerprints: v.optional(v.array(v.string())),
})

export async function fetchPushTopics(): Promise<PushTopicsResponse> {
  const { data } = await getPushTopicsApiV1PushTopicsGet({ throwOnError: true })
  const parsed = ensureValidResponse(pushTopicsSchema, data, "GET /api/v1/push/topics")
  return {
    allowed: parsed.allowed,
    topics: parsed.topics,
    has_preferences: parsed.has_preferences ?? false,
    updated_at: parsed.updated_at ?? null,
    device_fingerprints: parsed.device_fingerprints,
  }
}

const adminTopicsSchema = v.object({
  user_id: v.pipe(v.string(), v.uuid()),
  email: v.pipe(v.string(), v.trim(), v.minLength(1)),
  topics: v.array(v.pipe(v.string(), v.trim())),
  allowed_topics: v.array(v.pipe(v.string(), v.trim(), v.minLength(1))),
  updated_at: v.optional(v.nullable(v.string())),
})

export async function fetchAdminUserTopics(userId: string): Promise<AdminUserTopicsResponse> {
  // User_id is a UUID string — backend path param is now uuid.UUID, not int.
  const { data } = await adminGetUserTopicsApiV1PushAdminTopicsUserIdGet({
    path: { user_id: userId },
    throwOnError: true,
  })
  return ensureValidResponse(adminTopicsSchema, data, `GET /api/v1/push/admin/topics/${userId}`)
}

export async function updateAdminUserTopics(
  userId: string,
  topics: string[]
): Promise<AdminUserTopicsResponse> {
  // User_id is a UUID string — backend path param is now uuid.UUID, not int.
  const { data } = await adminUpdateUserTopicsApiV1PushAdminTopicsUserIdPut({
    path: { user_id: userId },
    body: { topics },
    throwOnError: true,
  })
  return ensureValidResponse(adminTopicsSchema, data, `PUT /api/v1/push/admin/topics/${userId}`)
}
