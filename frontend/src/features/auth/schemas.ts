import * as v from "valibot"

export const loginSchema = v.object({
  email: v.pipe(
    v.string(),
    v.minLength(1, "auth:messages.emailRequired"),
    v.email("auth:messages.invalidEmail")
  ),
  password: v.pipe(v.string(), v.minLength(1, "auth:messages.passwordRequired")),
  rememberEmail: v.optional(v.boolean()),
  trustDevice: v.optional(v.boolean()),
})

export type LoginValues = v.InferInput<typeof loginSchema>

/**
 * Special-use domains the backend's email-validator refuses, with their
 * subdomains: `name@example.test` is rejected, so the form rejects it first.
 */
const RESERVED_EMAIL_DOMAINS = ["arpa", "invalid", "local", "localhost", "onion", "test"]

export const hasReservedEmailDomain = (email: string): boolean => {
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase()
  return RESERVED_EMAIL_DOMAINS.some((name) => domain === name || domain.endsWith(`.${name}`))
}

/** The backend's limit for the profile name column. */
const NAME_MAX_LENGTH = 256

/**
 * The backend's deterministic policy for a new password (`password_*` in
 * app/core/config/mixins/mfa_settings.py, applied by app/auth/security.py).
 * Lengths count code points, as Python's `len` does, and a special character
 * is any character that is neither a letter nor a number (`not char.isalnum()`),
 * so spaces and punctuation count. The server's strength (zxcvbn) and breach
 * (HIBP) checks stay on the server; it names a failed one in its 400 `reason`.
 */
const PASSWORD_MIN_LENGTH = 12
const PASSWORD_MAX_LENGTH = 200

const codePointLength = (value: string): number => Array.from(value).length

type PolicyRuleId = "length" | "uppercase" | "lowercase" | "digit" | "special"

interface PasswordRule {
  id: PolicyRuleId
  /** The checklist label's translation key. */
  label: string
  test: (value: string) => boolean
}

const isLongEnough = (value: string): boolean => codePointLength(value) >= PASSWORD_MIN_LENGTH

/** Every rule a new password must meet, in the order the checklist shows them. */
export const PASSWORD_RULES: readonly PasswordRule[] = [
  { id: "length", label: "auth:register.passwordChip.minLength", test: isLongEnough },
  {
    id: "uppercase",
    label: "auth:register.passwordChip.uppercase",
    test: (value) => /\p{Uppercase}/u.test(value),
  },
  {
    id: "lowercase",
    label: "auth:register.passwordChip.lowercase",
    test: (value) => /\p{Lowercase}/u.test(value),
  },
  // Python's isdigit also accepts a few other digits such as "²"; asking for a
  // decimal digit never accepts a password the server would reject.
  {
    id: "digit",
    label: "auth:register.passwordChip.digit",
    test: (value) => /\p{Nd}/u.test(value),
  },
  {
    id: "special",
    label: "auth:register.passwordChip.special",
    test: (value) => /[^\p{L}\p{N}]/u.test(value),
  },
]

const hasEveryCharacterClass = (value: string): boolean =>
  PASSWORD_RULES.every((rule) => rule.test === isLongEnough || rule.test(value))

/** A new password: the policy's rules first, then the backend's field bound. */
const newPasswordField = v.pipe(
  v.string(),
  v.check(isLongEnough, "auth:validation.passwordMinLength"),
  v.check(hasEveryCharacterClass, "auth:validation.charClasses"),
  v.check(
    (value) => codePointLength(value) <= PASSWORD_MAX_LENGTH,
    "auth:fieldErrors.password.tooLong"
  )
)

/** The first message key a new password earns, or `null` when it meets the policy. */
export const newPasswordIssue = (value: string): string | null =>
  v.safeParse(newPasswordField, value).issues?.[0].message ?? null

export const registerSchema = v.pipe(
  v.object({
    full_name: v.pipe(
      v.string(),
      v.minLength(2, "auth:validation.nameMinLength"),
      v.maxLength(NAME_MAX_LENGTH, "auth:fieldErrors.nameTooLong")
    ),
    email: v.pipe(
      v.string(),
      v.email("auth:validation.emailInvalid"),
      v.check((email) => !hasReservedEmailDomain(email), "auth:fieldErrors.emailReserved")
    ),
    role: v.picklist(["student", "teacher", "admin"]),
    invite_code: v.optional(v.string()),
    password: newPasswordField,
    confirmPassword: v.pipe(v.string(), v.minLength(1, "auth:validation.confirmPasswordRequired")),
  }),
  v.forward(
    v.check((data) => data.password === data.confirmPassword, "auth:validation.passwordsMismatch"),
    ["confirmPassword"]
  ),
  v.forward(
    v.check((data) => {
      if (["teacher", "admin"].includes(data.role) && !data.invite_code) {
        return false
      }
      return true
    }, "auth:validation.inviteCodeRequired"),
    ["invite_code"]
  )
)

export type RegisterValues = v.InferInput<typeof registerSchema>

export const resetPasswordSchema = v.object({
  email: v.pipe(v.string(), v.email("auth:messages.invalidEmail")),
})

export type ResetPasswordValues = v.InferInput<typeof resetPasswordSchema>

export const newPasswordSchema = v.pipe(
  v.object({
    password: newPasswordField,
    confirmPassword: v.pipe(v.string(), v.minLength(1, "auth:validation.confirmPasswordRequired")),
  }),
  v.forward(
    v.check((data) => data.password === data.confirmPassword, "auth:validation.passwordsMismatch"),
    ["confirmPassword"]
  )
)

export type NewPasswordValues = v.InferInput<typeof newPasswordSchema>
