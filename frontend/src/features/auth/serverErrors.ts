import { AxiosHeaders, isAxiosError, type AxiosResponse } from "axios"
import type { TFunction } from "i18next"
import * as v from "valibot"

/** The public auth forms that report server rejections. */
export type AuthSubmitForm = "register" | "password-reset"

/** Form fields a server rejection can point at. */
export type AuthField = "full_name" | "role" | "email" | "invite_code" | "password"

/** Localized feedback for a failed submission: per-field messages and a form message. */
export interface AuthSubmitFailure {
  fields: Partial<Record<AuthField, string>>
  form: string | null
}

const FORM_FIELDS: Record<AuthSubmitForm, readonly AuthField[]> = {
  register: ["full_name", "role", "email", "invite_code", "password"],
  "password-reset": ["password"],
}

/**
 * RFC 7807 problem details; `code` names the rejected input when the server
 * knows it, and `reason` the rule a rejected password broke.
 */
const ProblemSchema = v.object({
  detail: v.optional(v.string()),
  code: v.optional(v.string()),
  reason: v.optional(v.string()),
})

/**
 * The localized message for each rule a password rejection's `reason` names:
 * the policy's own rules, the strength (zxcvbn) and breach (HIBP) checks only
 * the server runs, and an unavailable breach check.
 */
const PASSWORD_REASON_KEYS = new Map([
  ["password_too_short", "auth:validation.passwordMinLength"],
  ["password_too_long", "auth:fieldErrors.password.tooLong"],
  ["password_missing_classes", "auth:validation.charClasses"],
  ["password_too_weak", "auth:fieldErrors.password.tooWeak"],
  ["password_breached", "auth:reset.pwnedWarning"],
  ["password_check_unavailable", "auth:messages.serviceUnavailable"],
])

type Problem = v.InferOutput<typeof ProblemSchema>

const problemOf = (data: unknown): Problem => {
  const problem = v.safeParse(ProblemSchema, data)
  return problem.success ? problem.output : {}
}

const passwordRejection = (problem: Problem, t: TFunction): string => {
  const reasonKey = PASSWORD_REASON_KEYS.get(problem.reason ?? "")
  if (reasonKey) return t(reasonKey)
  // An older server, or a reason this client does not know: its own text.
  return problem.detail?.trim() || t("auth:fieldErrors.password.rejected")
}

/**
 * The localized message for a new password the server rejected (a 400 whose
 * `code` is `password_rejected`), or `null` for any other failure.
 */
export const describePasswordRejection = (error: unknown, t: TFunction): string | null => {
  const response = isAxiosError(error) ? error.response : undefined
  if (response?.status !== 400) return null
  const problem = problemOf(response.data)
  return problem.code === "password_rejected" ? passwordRejection(problem, t) : null
}

/** FastAPI request validation lists one issue per rejected input. */
const ValidationErrorSchema = v.object({ detail: v.array(v.unknown()) })

const ValidationIssueSchema = v.object({
  loc: v.array(v.union([v.string(), v.number()])),
  type: v.optional(v.string()),
  msg: v.optional(v.string()),
})

type ValidationIssue = v.InferOutput<typeof ValidationIssueSchema>

/** email-validator's wording for special-use domains such as `.test` or `.local`. */
const RESERVED_DOMAIN_REASON = "special-use or reserved name"

const formOnly = (form: string): AuthSubmitFailure => ({ fields: {}, form })

const isFormField = (form: AuthSubmitForm, name: unknown): name is AuthField =>
  FORM_FIELDS[form].some((field) => field === name)

const fieldMessage = (field: AuthField, issue: ValidationIssue, t: TFunction): string => {
  switch (field) {
    case "email":
      return issue.msg?.includes(RESERVED_DOMAIN_REASON)
        ? t("auth:fieldErrors.emailReserved")
        : t("auth:validation.emailInvalid")
    case "password":
      if (issue.type === "string_too_short") return t("auth:validation.passwordMinLength")
      if (issue.type === "string_too_long") return t("auth:fieldErrors.password.tooLong")
      return t("auth:fieldErrors.checkInput")
    case "full_name":
      return issue.type === "string_too_long"
        ? t("auth:fieldErrors.nameTooLong")
        : t("auth:fieldErrors.nameInvalid")
    case "role":
      return t("auth:fieldErrors.roleInvalid")
    case "invite_code":
      return t("auth:fieldErrors.inviteInvalid")
  }
}

const validationFailure = (
  data: unknown,
  form: AuthSubmitForm,
  t: TFunction
): AuthSubmitFailure => {
  const parsed = v.safeParse(ValidationErrorSchema, data)
  if (!parsed.success || parsed.output.detail.length === 0) {
    return formOnly(t("auth:fieldErrors.checkInput"))
  }
  const fields: AuthSubmitFailure["fields"] = {}
  let invalidLink = false
  let unmatched = false
  for (const raw of parsed.output.detail) {
    const issue = v.safeParse(ValidationIssueSchema, raw)
    const [where, name] = issue.success ? issue.output.loc : []
    if (issue.success && where === "body" && isFormField(form, name)) {
      fields[name] ??= fieldMessage(name, issue.output, t)
    } else if (form === "password-reset" && where === "body" && name === "token") {
      invalidLink = true
    } else {
      unmatched = true
    }
  }
  if (invalidLink) return { fields, form: t("auth:reset.invalidLink") }
  return { fields, form: unmatched ? t("auth:fieldErrors.checkInput") : null }
}

const retryAfterSeconds = (headers: AxiosResponse["headers"]): number | null => {
  const value = AxiosHeaders.from(headers as AxiosHeaders).get("retry-after")
  const seconds = typeof value === "string" ? Number.parseFloat(value) : Number.NaN
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null
}

const formatRetryWait = (seconds: number, t: TFunction): string => {
  if (seconds < 60) return t("auth:login.duration.seconds", { count: seconds })
  if (seconds < 3600) {
    return t("auth:login.duration.minutes", { count: Math.ceil(seconds / 60) })
  }
  return t("auth:login.duration.hours", { count: Math.ceil(seconds / 3600) })
}

/**
 * The refusal of a sign-in because every session slot is taken. The server
 * answers with the bare code, so the sentence is the UI's.
 */
export const describeSessionLimit = (error: unknown, t: TFunction): string | null => {
  if (!isAxiosError(error)) return null
  const data = error.response?.data as { detail?: unknown } | null | undefined
  return data?.detail === "too_many_sessions" ? t("common:errors.tooManySessions") : null
}

/**
 * The localized message for a rate-limited auth request (a 429), with the
 * Retry-After wait when the server sent one, or `null` for any other failure.
 * Login, registration and password reset share it, so each form words the
 * limit the same way in the UI's language instead of showing the API detail.
 */
export const describeRateLimit = (error: unknown, t: TFunction): string | null => {
  const response = isAxiosError(error) ? error.response : undefined
  if (response?.status !== 429) return null
  const seconds = retryAfterSeconds(response.headers)
  return seconds === null
    ? t("auth:messages.rateLimited")
    : t("auth:messages.rateLimitedRetry", { duration: formatRetryWait(seconds, t) })
}

/**
 * The feedback a public auth form shows when its submission fails:
 * - 429: the rate-limit message, with the Retry-After wait when the server sent one;
 * - 422: each rejected input on its own field, in the form's own localized copy;
 *   anything else asks to check the entered data;
 * - 400 with an RFC 7807 `code`: the invitation or password field the code names,
 *   a password with the localized rule its `reason` names (else the server's text);
 * - other 4xx: the server's localized `detail`, else the form's own `rejected` copy;
 * - 5xx, and network, timeout or other failures without a response: try again later.
 */
export const describeAuthSubmitError = (
  error: unknown,
  form: AuthSubmitForm,
  t: TFunction,
  rejected: string
): AuthSubmitFailure => {
  const response = isAxiosError(error) ? error.response : undefined
  if (!response || response.status < 400 || response.status >= 500) {
    return formOnly(t("auth:messages.serviceUnavailable"))
  }
  const rateLimited = describeRateLimit(error, t)
  if (rateLimited !== null) return formOnly(rateLimited)
  if (response.status === 422) return validationFailure(response.data, form, t)

  const problem = problemOf(response.data)
  if (problem.code === "invalid_invite" && isFormField(form, "invite_code")) {
    return { fields: { invite_code: t("auth:fieldErrors.inviteInvalid") }, form: null }
  }
  if (problem.code === "password_rejected") {
    return { fields: { password: passwordRejection(problem, t) }, form: null }
  }
  return formOnly(problem.detail?.trim() || rejected)
}
