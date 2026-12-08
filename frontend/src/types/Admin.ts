export interface FeatureFlag {
  name: string
  enabled: boolean
  default: boolean
  description: string
  provider: string
  evaluation_reason: string
  management: "gitops"
  config_path: string
}

/** Persisted security audit log entry (UUID identifiers serialized as strings). */
export interface AuditLog {
  id: string
  actor_user_id?: string | null
  actor_name?: string | null
  subject_user_id?: string | null
  subject_name?: string | null
  resource_type: string
  resource_id?: string | null
  action: string
  context?: Record<string, unknown> | null
  ip_address?: string | null
  user_agent?: string | null
  created_at: string
  is_valid: boolean
  /** Signature format reported by the verifier; unknown future values fail closed in the UI. */
  signature_scheme?: string
  /** Persisted-row fields covered by this signature. */
  authenticated_fields?: string[]
  /** Persisted-row or joined display fields not covered by this signature. */
  unauthenticated_fields?: string[]
}

export interface AuditLogList {
  items: AuditLog[]
  total: number
}
