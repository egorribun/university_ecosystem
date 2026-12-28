export const SERVICE_WORKER_MESSAGE_TYPES = {
  SKIP_WAITING: "SKIP_WAITING",
  PROCESS_NOTIFICATION_CLICK_QUEUE: "PROCESS_NOTIFICATION_CLICK_QUEUE",
  REQUEST_API_SESSION_CACHE_KEY: "REQUEST_API_SESSION_CACHE_KEY",
  SET_API_SESSION_CACHE_KEY: "SET_API_SESSION_CACHE_KEY",
  CLEAR_API_CACHE: "CLEAR_API_CACHE",
  SUSPEND_API_CACHE: "SUSPEND_API_CACHE",
  PROCESS_OFFLINE_QUEUES: "PROCESS_OFFLINE_QUEUES",
} as const

/** Only the pre-handler CSRF rejection carries this first-party marker. */
export const CSRF_REJECTED_HEADER = "x-csrf-rejected"

/**
 * Worker-to-window notice that one queued record was dead-lettered. It names the queue and
 * the reason only: no URL, payload, record id or account identity.
 */
export const OFFLINE_DEAD_LETTER_MESSAGE_TYPE = "offline-dead-letter"

/** A payload-free signal; the window reads the current subscription itself. */
export const PUSH_SUBSCRIPTION_CHANGED_MESSAGE_TYPE = "PUSH_SUBSCRIPTION_CHANGED"

/** Refresh hint sent to open windows after a targeted push is confirmed for the signed-in account. */
export const PUSH_NOTIFICATION_MESSAGE_TYPE = "PUSH_NOTIFICATION"

export type ApiCacheControlMessage =
  | {
      type: typeof SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY
      sessionHash?: string | null
      sessionScope?: string
    }
  | {
      type: typeof SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE
    }
  | {
      type: typeof SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE
    }

export type ServiceWorkerMessage =
  | { type: typeof SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING }
  | { type: typeof SERVICE_WORKER_MESSAGE_TYPES.PROCESS_NOTIFICATION_CLICK_QUEUE }
  | { type: typeof SERVICE_WORKER_MESSAGE_TYPES.PROCESS_OFFLINE_QUEUES }
  | ApiCacheControlMessage
