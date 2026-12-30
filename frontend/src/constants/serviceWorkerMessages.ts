export const SERVICE_WORKER_MESSAGE_TYPES = {
  SKIP_WAITING: "SKIP_WAITING",
  REQUEST_API_SESSION_CACHE_KEY: "REQUEST_API_SESSION_CACHE_KEY",
  SET_API_SESSION_CACHE_KEY: "SET_API_SESSION_CACHE_KEY",
  CLEAR_API_CACHE: "CLEAR_API_CACHE",
  SUSPEND_API_CACHE: "SUSPEND_API_CACHE",
} as const

/** Only the pre-handler CSRF rejection carries this first-party marker. */
export const CSRF_REJECTED_HEADER = "x-csrf-rejected"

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
  { type: typeof SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING } | ApiCacheControlMessage
