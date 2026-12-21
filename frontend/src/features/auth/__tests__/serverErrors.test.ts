import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios"
import type { TFunction } from "i18next"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

import {
  describeAuthSubmitError,
  describePasswordRejection,
  describeRateLimit,
  type AuthSubmitForm,
} from "@/features/auth/serverErrors"
import i18n from "@/i18n/config"

const t = i18n.t.bind(i18n) as TFunction
const REJECTED = "The form's own rejection copy"

function responseError(
  status: number,
  data: unknown,
  headers: Record<string, string> = {}
): AxiosError {
  const config = { headers: new AxiosHeaders() }
  const response = {
    status,
    statusText: "",
    data,
    headers: new AxiosHeaders(headers),
    config,
  } as AxiosResponse
  return new AxiosError("Request failed", "ERR_BAD_RESPONSE", config, {}, response)
}

/** A FastAPI 422 body with one issue per entry. */
const validationError = (...issues: unknown[]) => responseError(422, { detail: issues })
const issue = (field: string, type: string, msg = "rejected") => ({
  loc: ["body", field],
  type,
  msg,
})

/** The expected message on the password field. */
const passwordField = (message: string) => ({ password: message })

const failureOf = (error: unknown, form: AuthSubmitForm = "register") =>
  describeAuthSubmitError(error, form, t, REJECTED)

const RESERVED_EMAIL_MESSAGE =
  "value is not a valid email address: The part after the @-sign is a special-use or reserved name that cannot be used with email."

describe("describeAuthSubmitError", () => {
  beforeAll(async () => {
    await i18n.loadNamespaces("auth")
    await i18n.changeLanguage("en")
  })

  afterEach(async () => {
    await i18n.changeLanguage("en")
  })

  it.each([
    ["30", "Too many attempts. Try again in 30 seconds."],
    ["0.4", "Too many attempts. Try again in 1 second."],
    ["90", "Too many attempts. Try again in 2 minutes."],
    ["7200", "Too many attempts. Try again in 2 hours."],
  ])("reports a 429 with its Retry-After wait of %s seconds", (retryAfter, expected) => {
    const error = responseError(
      429,
      { detail: "Rate limit exceeded" },
      { "Retry-After": retryAfter }
    )

    expect(failureOf(error)).toEqual({ fields: {}, form: expected })
  })

  it("words the Retry-After wait in the active language", async () => {
    await i18n.changeLanguage("ru")
    const error = responseError(429, null, { "retry-after": "120" })

    expect(failureOf(error).form).toBe("Слишком много попыток. Попробуйте снова через 2 минуты.")
  })

  it.each([
    ["no Retry-After header", {}],
    ["a non-numeric Retry-After", { "Retry-After": "soon" }],
    ["a zero Retry-After", { "Retry-After": "0" }],
  ])("reports a 429 with %s without a wait", (_label, headers) => {
    const error = responseError(429, { detail: "Rate limit exceeded" }, headers)

    expect(failureOf(error).form).toBe("Too many attempts. Try again later.")
  })

  it.each([
    [
      "an invalid email",
      issue("email", "value_error", "value is not a valid email address: It has no @-sign."),
      { email: "Invalid email address" },
    ],
    [
      "a reserved email domain",
      issue("email", "value_error", RESERVED_EMAIL_MESSAGE),
      { email: "This domain is reserved and can't receive email. Use your real address" },
    ],
    [
      "a short password",
      issue("password", "string_too_short"),
      passwordField("Password must be at least 12 characters"),
    ],
    [
      "a long password",
      issue("password", "string_too_long"),
      passwordField("Password must be at most 200 characters"),
    ],
    [
      "another password issue",
      issue("password", "string_type"),
      passwordField("Check the entered data."),
    ],
    [
      "a long name",
      issue("full_name", "string_too_long"),
      { full_name: "Name must be at most 256 characters" },
    ],
    ["an invalid name", issue("full_name", "string_type"), { full_name: "Check the name" }],
    ["an unknown role", issue("role", "enum"), { role: "Choose a role from the list" }],
    [
      "an invalid invite code",
      issue("invite_code", "string_type"),
      { invite_code: "The invite code is invalid, inactive or already used" },
    ],
  ])("puts a 422 for %s on its registration field", (_label, rejected, fields) => {
    expect(failureOf(validationError(rejected))).toEqual({ fields, form: null })
  })

  it("localizes the field messages in the active language", async () => {
    await i18n.changeLanguage("ru")

    expect(
      failureOf(validationError(issue("email", "value_error", RESERVED_EMAIL_MESSAGE)))
    ).toEqual({
      fields: { email: "Этот домен зарезервирован и не принимает почту. Укажите настоящий адрес" },
      form: null,
    })
  })

  it("keeps the first issue of a field and reports every rejected field", () => {
    const failure = failureOf(
      validationError(
        issue("password", "string_too_short"),
        issue("password", "string_too_long"),
        issue("email", "value_error")
      )
    )

    expect(failure).toEqual({
      fields: {
        ...passwordField("Password must be at least 12 characters"),
        email: "Invalid email address",
      },
      form: null,
    })
  })

  it.each([
    ["an input the form does not have", validationError(issue("group_id", "uuid_parsing"))],
    ["an issue outside the body", validationError({ loc: ["query", "lang"], type: "enum" })],
    ["a malformed issue", validationError({ type: "missing" })],
    ["an empty issue list", validationError()],
    ["a non-list detail", responseError(422, { detail: "Unprocessable" })],
  ])("asks to check the entered data for a 422 with %s", (_label, error) => {
    expect(failureOf(error)).toEqual({ fields: {}, form: "Check the entered data." })
  })

  it("names the matched field and asks to check the rest", () => {
    expect(
      failureOf(validationError(issue("email", "value_error"), issue("group_id", "uuid_parsing")))
    ).toEqual({ fields: { email: "Invalid email address" }, form: "Check the entered data." })
  })

  it("maps only the reset form's own inputs, and a rejected token to the link", () => {
    expect(
      failureOf(validationError(issue("password", "string_too_long")), "password-reset")
    ).toEqual({ fields: passwordField("Password must be at most 200 characters"), form: null })
    expect(failureOf(validationError(issue("token", "string_type")), "password-reset")).toEqual({
      fields: {},
      form: "The reset link is invalid.",
    })
    expect(failureOf(validationError(issue("email", "value_error")), "password-reset")).toEqual({
      fields: {},
      form: "Check the entered data.",
    })
  })

  it("puts an invalid invitation on the invite field", () => {
    const error = responseError(400, {
      detail: "Неверный или неактивный код",
      code: "invalid_invite",
    })

    expect(failureOf(error)).toEqual({
      fields: { invite_code: "The invite code is invalid, inactive or already used" },
      form: null,
    })
    // The reset form has no invite field: the server's reason is the form message.
    expect(failureOf(error, "password-reset")).toEqual({
      fields: {},
      form: "Неверный или неактивный код",
    })
  })

  it("puts a rejected password and the server's reason on the password field", () => {
    const reason = "This password has appeared in data breaches. Choose a different password."

    expect(failureOf(responseError(400, { detail: reason, code: "password_rejected" }))).toEqual({
      fields: { password: reason },
      form: null,
    })
    expect(failureOf(responseError(400, { detail: " ", code: "password_rejected" }))).toEqual({
      fields: passwordField("Choose a different password"),
      form: null,
    })
  })

  it.each([
    ["password_too_short", "Password must be at least 12 characters"],
    ["password_too_long", "Password must be at most 200 characters"],
    [
      "password_missing_classes",
      "Use upper- and lowercase letters, a digit and a special character",
    ],
    ["password_too_weak", "Too easy to guess. Avoid common words and patterns"],
    [
      "password_breached",
      "This password has appeared in breaches — please choose a different one.",
    ],
    ["password_check_unavailable", "The service is temporarily unavailable. Try again later."],
  ])("localizes a password rejected for %s on the password field", (reason, expected) => {
    // The server's own text can be in another language: the reason wins.
    const error = responseError(400, {
      detail: "Пароль отклонён сервером",
      code: "password_rejected",
      reason,
    })

    expect(failureOf(error)).toEqual({ fields: passwordField(expected), form: null })
    expect(failureOf(error, "password-reset")).toEqual({
      fields: passwordField(expected),
      form: null,
    })
  })

  it("localizes a password rejection's reason in the active language", async () => {
    await i18n.changeLanguage("ru")
    const error = responseError(400, {
      detail: "Password is too weak",
      code: "password_rejected",
      reason: "password_too_weak",
    })

    expect(failureOf(error)).toEqual({
      fields: passwordField("Пароль легко угадать. Избегайте частых слов и шаблонов"),
      form: null,
    })
  })

  it("falls back to the server's text for a reason this client does not know", () => {
    const detail = "Choose a password without your name"
    const error = responseError(400, {
      detail,
      code: "password_rejected",
      reason: "password_contains_name",
    })

    expect(failureOf(error)).toEqual({ fields: passwordField(detail), form: null })
  })

  it.each([400, 403, 404, 409])("shows the localized detail of a %s rejection", (status) => {
    const detail = "Ссылка для сброса пароля недействительна или устарела."

    expect(failureOf(responseError(status, { detail: `  ${detail}\n` }))).toEqual({
      fields: {},
      form: detail,
    })
  })

  it.each([
    ["a detail object", { detail: { error: "code", message: "text" } }],
    ["a blank detail", { detail: "   " }],
    ["no detail", { title: "Bad Request" }],
    ["a null body", null],
    ["a text body", "Bad Request"],
  ])("uses the form's own copy for a rejection with %s", (_label, data) => {
    expect(failureOf(responseError(400, data))).toEqual({ fields: {}, form: REJECTED })
  })

  it.each([
    ["a 5xx response", responseError(503, { detail: "Upstream unavailable" })],
    ["a redirect response", responseError(302, { detail: "Moved" })],
    ["a network error", new AxiosError("Network Error", "ERR_NETWORK")],
    ["a non-HTTP failure", "offline"],
  ])("asks to try again later after %s", (_label, error) => {
    expect(failureOf(error)).toEqual({
      fields: {},
      form: "The service is temporarily unavailable. Try again later.",
    })
  })

  it.each([
    ["59", "Too many attempts. Try again in 59 seconds."],
    ["60", "Too many attempts. Try again in 1 minute."],
    ["3599", "Too many attempts. Try again in 60 minutes."],
    ["3600", "Too many attempts. Try again in 1 hour."],
  ])("switches Retry-After units at minute and hour boundaries (%s s)", (retryAfter, expected) => {
    const error = responseError(429, null, { "Retry-After": retryAfter })

    expect(failureOf(error)).toEqual({ fields: {}, form: expected })
  })

  it("ignores a 422 field name reported outside the request body", () => {
    expect(failureOf(validationError({ loc: ["query", "email"], type: "value_error" }))).toEqual({
      fields: {},
      form: "Check the entered data.",
    })
  })

  it.each([
    [
      "on the registration form",
      "register" as const,
      { loc: ["body", "token"], type: "string_type" },
    ],
    [
      "outside the password-reset body",
      "password-reset" as const,
      { loc: ["query", "token"], type: "string_type" },
    ],
  ])(
    "does not treat a token validation issue %s as an invalid reset link",
    (_label, form, rawIssue) => {
      expect(failureOf(validationError(rawIssue), form)).toEqual({
        fields: {},
        form: "Check the entered data.",
      })
    }
  )
})

describe("describePasswordRejection", () => {
  beforeAll(async () => {
    await i18n.loadNamespaces("auth")
    await i18n.changeLanguage("en")
  })

  it("localizes the rule a rejected new password broke", () => {
    const error = responseError(400, {
      detail: "Bad request: weak",
      code: "password_rejected",
      reason: "password_missing_classes",
    })

    expect(describePasswordRejection(error, t)).toBe(
      "Use upper- and lowercase letters, a digit and a special character"
    )
  })

  it("keeps the server's text, or the generic copy, without a known reason", () => {
    const withText = responseError(400, { detail: "  Too common  ", code: "password_rejected" })
    const blank = responseError(400, { detail: "", code: "password_rejected" })

    expect(describePasswordRejection(withText, t)).toBe("Too common")
    expect(describePasswordRejection(blank, t)).toBe("Choose a different password")
  })

  it.each([
    ["another 400", responseError(400, { detail: "Wrong current password" })],
    ["another code", responseError(400, { detail: "Same", code: "password_same" })],
    ["a non-object body", responseError(400, "Bad Request")],
    [
      "another status",
      responseError(422, { detail: "Rejected", code: "password_rejected", reason: "x" }),
    ],
    ["a network error", new AxiosError("Network Error", "ERR_NETWORK")],
    ["a non-HTTP failure", new Error("offline")],
  ])("returns null for %s", (_label, error) => {
    expect(describePasswordRejection(error, t)).toBeNull()
  })
})

describe("describeRateLimit", () => {
  beforeAll(async () => {
    await i18n.loadNamespaces("auth")
    await i18n.changeLanguage("en")
  })

  afterEach(async () => {
    await i18n.changeLanguage("en")
  })

  // The login form shares the registration and reset forms' 429 copy.
  it.each([
    [{ "Retry-After": "30" }, "Too many attempts. Try again in 30 seconds."],
    [{ "Retry-After": "90" }, "Too many attempts. Try again in 2 minutes."],
    [{}, "Too many attempts. Try again later."],
  ])("words a 429 with %o like the auth forms", (headers, expected) => {
    const error = responseError(429, { detail: "Rate limit exceeded" }, headers)

    expect(describeRateLimit(error, t)).toBe(expected)
    expect(failureOf(error).form).toBe(expected)
  })

  it("words the wait in the active language instead of the API detail", async () => {
    await i18n.changeLanguage("ru")
    const error = responseError(429, { detail: "Слишком много запросов" }, { "Retry-After": "42" })

    expect(describeRateLimit(error, t)).toBe(
      "Слишком много попыток. Попробуйте снова через 42 секунды."
    )
  })

  it.each([
    ["a 401", responseError(401, { detail: "Invalid credentials" })],
    ["a 423", responseError(423, { detail: "Locked" }, { "Retry-After": "30" })],
    ["a 503", responseError(503, null, { "Retry-After": "30" })],
    ["a network failure", new AxiosError("Network Error", "ERR_NETWORK")],
    ["a plain error", new Error("Too many requests")],
  ])("leaves %s to the caller", (_label, error) => {
    expect(describeRateLimit(error, t)).toBeNull()
  })
})
