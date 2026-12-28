import type { AdminUserTopicsResponse, PushSubscriptionOut } from "@/api/generated"

export type PushSubscriptionResponse = PushSubscriptionOut

export type PushTopicsResponse = {
  /** Digests of the registered endpoints; a browser not named has been replaced. */
  device_fingerprints?: string[]
  allowed: string[]
  topics: string[]
  has_preferences?: boolean
  updated_at?: string | null
}

export type { AdminUserTopicsResponse }
