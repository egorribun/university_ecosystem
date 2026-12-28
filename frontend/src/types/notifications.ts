import type { AdminUserTopicsResponse, PushSubscriptionOut } from "@/api/generated"

export type PushSubscriptionResponse = PushSubscriptionOut

export type PushTopicsResponse = {
  allowed: string[]
  topics: string[]
  has_preferences?: boolean
  updated_at?: string | null
}

export type { AdminUserTopicsResponse }
