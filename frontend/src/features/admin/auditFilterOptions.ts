import type { ListAuditLogsApiV1AdminAuditGetData } from "@/api/generated/types.gen"

type AuditQuery = NonNullable<ListAuditLogsApiV1AdminAuditGetData["query"]>
type AuditResourceType = NonNullable<AuditQuery["resource_type"]>
type AuditAction = NonNullable<AuditQuery["action"]>

// The values the audit endpoint accepts for its two filters; it answers 400 for
// anything else. Typing the lists against the generated query enums turns a value
// the API rejects, and a value it gained that is missing here, into compile errors.
type Exhaustive<Listed extends readonly string[], All extends string> = [
  Exclude<All, Listed[number]>,
] extends [never]
  ? Listed
  : never

const RESOURCE_TYPES = [
  "chat",
  "event",
  "file",
  "news",
  "notification",
  "profile",
  "semester",
  "session",
] as const satisfies readonly AuditResourceType[]

const ACTIONS = [
  "access.denied",
  "access.rate_limit",
  "admin.role.change",
  "admin.user.create",
  "admin.user.delete",
  "admin.user.modify",
  "auth.login.failure",
  "auth.login.success",
  "auth.logout",
  "auth.logout.revoked",
  "auth.register",
  "auth.token.refresh",
  "data.delete",
  "data.export",
  "data.modify",
  "data.view",
  "delete",
  "export",
  "mfa.disable",
  "mfa.enroll.complete",
  "mfa.enroll.start",
  "mfa.recovery_code.used",
  "mfa.verify.failure",
  "mfa.verify.success",
  "password.change",
  "password.reset.complete",
  "password.reset.request",
  "read",
  "users.avatar.upload",
  "users.delete",
  "users.email.change",
  "users.profile.update",
] as const satisfies readonly AuditAction[]

export const AUDIT_RESOURCE_TYPES: Exhaustive<typeof RESOURCE_TYPES, AuditResourceType> =
  RESOURCE_TYPES
export const AUDIT_ACTIONS: Exhaustive<typeof ACTIONS, AuditAction> = ACTIONS
