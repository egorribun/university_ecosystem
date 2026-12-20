import * as v from "valibot"
import { describe, expect, it } from "vitest"

import {
  hasReservedEmailDomain,
  newPasswordIssue,
  newPasswordSchema,
  PASSWORD_RULES,
  registerSchema,
} from "@/features/auth/schemas"

const ACCEPTED = "Long-enough-1"

const registration = (overrides: Record<string, string>) => ({
  full_name: "Test User",
  email: "person@example.com",
  role: "student",
  password: ACCEPTED,
  confirmPassword: ACCEPTED,
  ...overrides,
})

const messages = (input: unknown) =>
  (v.safeParse(registerSchema, input).issues ?? []).map((issue) => [
    v.getDotPath(issue),
    issue.message,
  ])

/** The ids of the rules `value` meets, in checklist order. */
const metRules = (value: string) =>
  PASSWORD_RULES.filter((rule) => rule.test(value)).map((rule) => rule.id)

describe("registration limits shared with the backend", () => {
  it.each([
    "person@example.test",
    "person@mail.Example.TEST",
    "person@printer.local",
    "person@db.localhost",
    "person@hidden.onion",
    "person@site.invalid",
    "person@reverse.arpa",
  ])("rejects the special-use domain of %s", (email) => {
    expect(hasReservedEmailDomain(email)).toBe(true)
    expect(messages(registration({ email }))).toEqual([["email", "auth:fieldErrors.emailReserved"]])
  })

  it.each(["person@example.com", "person@test.com", "person@latest.io", "person@local.ru"])(
    "accepts the ordinary domain of %s",
    (email) => {
      expect(hasReservedEmailDomain(email)).toBe(false)
      expect(messages(registration({ email }))).toEqual([])
    }
  )

  it("accepts a 256-character name and rejects a longer one", () => {
    expect(messages(registration({ full_name: "N".repeat(256) }))).toEqual([])
    expect(messages(registration({ full_name: "N".repeat(257) }))).toEqual([
      ["full_name", "auth:fieldErrors.nameTooLong"],
    ])
  })

  it("accepts a 200-character password and rejects a longer one", () => {
    const longest = `Aa1!${"x".repeat(196)}`
    const tooLong = `${longest}x`

    expect(messages(registration({ password: longest, confirmPassword: longest }))).toEqual([])
    expect(messages(registration({ password: tooLong, confirmPassword: tooLong }))).toEqual([
      ["password", "auth:fieldErrors.password.tooLong"],
    ])
  })
})

describe("the server's password policy", () => {
  it("lists every rule in checklist order", () => {
    expect(PASSWORD_RULES.map((rule) => [rule.id, rule.label])).toEqual([
      ["length", "auth:register.passwordChip.minLength"],
      ["uppercase", "auth:register.passwordChip.uppercase"],
      ["lowercase", "auth:register.passwordChip.lowercase"],
      ["digit", "auth:register.passwordChip.digit"],
      ["special", "auth:register.passwordChip.special"],
    ])
  })

  it("needs at least 12 characters", () => {
    const eleven = "Aa1!aaaaaaa"
    const twelve = `${eleven}a`

    expect(metRules(eleven)).toEqual(["uppercase", "lowercase", "digit", "special"])
    expect(newPasswordIssue(eleven)).toBe("auth:validation.passwordMinLength")
    expect(metRules(twelve)).toEqual(["length", "uppercase", "lowercase", "digit", "special"])
    expect(newPasswordIssue(twelve)).toBeNull()
  })

  it.each([
    ["uppercase", "long-enough-1"],
    ["lowercase", "LONG-ENOUGH-1"],
    ["digit", "Long-enough-x"],
    ["special", "Longenough12"],
  ])("rejects a password without a %s character", (missing, candidate) => {
    expect(metRules(candidate)).not.toContain(missing)
    expect(metRules(candidate)).toHaveLength(4)
    expect(newPasswordIssue(candidate)).toBe("auth:validation.charClasses")
  })

  it("reports the length before the character classes", () => {
    expect(newPasswordIssue("")).toBe("auth:validation.passwordMinLength")
    expect(newPasswordIssue("short")).toBe("auth:validation.passwordMinLength")
    expect(newPasswordIssue("x".repeat(12))).toBe("auth:validation.charClasses")
  })

  it("counts code points as the server does, not UTF-16 units", () => {
    // Seven emoji are fourteen UTF-16 units but seven characters.
    const elevenCharacters = `Aa1!${"😀".repeat(7)}`
    const twoHundredCharacters = `Aa1${"😀".repeat(197)}`

    expect(elevenCharacters.length).toBe(18)
    expect(newPasswordIssue(elevenCharacters)).toBe("auth:validation.passwordMinLength")
    expect(newPasswordIssue(twoHundredCharacters)).toBeNull()
    expect(newPasswordIssue(`${twoHundredCharacters}😀`)).toBe("auth:fieldErrors.password.tooLong")
  })

  it("reads letter case and digits in any script, as Python does", () => {
    expect(metRules("Пароль")).toEqual(["uppercase", "lowercase"])
    expect(metRules("ÜBER straße")).toEqual(["uppercase", "lowercase", "special"])
    expect(metRules("٣")).toEqual(["digit"])
    expect(newPasswordIssue("Пароль-доступ٣")).toBeNull()
  })

  it("counts any character that is not a letter or number as special", () => {
    expect(metRules(" ")).toEqual(["special"])
    expect(metRules("_")).toEqual(["special"])
    expect(metRules("😀")).toEqual(["special"])
    expect(newPasswordIssue("Long enough 1")).toBeNull()
  })

  it("never accepts a digit the server might not count", () => {
    // Python's isdigit accepts a superscript two; asking for a decimal digit
    // keeps the client from ever passing a password the server rejects.
    expect(metRules("²")).toEqual([])
    expect(newPasswordIssue("Long-enough-²")).toBe("auth:validation.charClasses")
  })

  it("applies the same rules to a new password after a reset", () => {
    const parse = (password: string, confirmPassword = password) =>
      (v.safeParse(newPasswordSchema, { password, confirmPassword }).issues ?? []).map((issue) => [
        v.getDotPath(issue),
        issue.message,
      ])

    expect(parse(ACCEPTED)).toEqual([])
    expect(parse("long-enough-1")).toEqual([["password", "auth:validation.charClasses"]])
    expect(parse("Short-1")).toEqual([["password", "auth:validation.passwordMinLength"]])
    expect(parse(ACCEPTED, "Long-enough-2")).toEqual([
      ["confirmPassword", "auth:validation.passwordsMismatch"],
    ])
  })
})

describe("reserved domains and role invite requirements", () => {
  it.each([
    "person@arpa",
    "person@invalid",
    "person@local",
    "person@localhost",
    "person@onion",
    "person@test",
    "person@LOCALHOST",
  ])("rejects the bare special-use domain of %s", (email) => {
    expect(hasReservedEmailDomain(email)).toBe(true)
  })

  it("checks only the domain after the @ sign", () => {
    expect(hasReservedEmailDomain("user.test@example.com")).toBe(false)
    expect(hasReservedEmailDomain("a@test")).toBe(true)
  })

  it("requires an invite code for teacher and admin registrations, not students", () => {
    expect(messages(registration({ role: "admin" }))).toEqual([
      ["invite_code", "auth:validation.inviteCodeRequired"],
    ])
    expect(messages(registration({ role: "admin", invite_code: "" }))).toEqual([
      ["invite_code", "auth:validation.inviteCodeRequired"],
    ])
    expect(messages(registration({ role: "admin", invite_code: "faculty-code" }))).toEqual([])
    expect(messages(registration({ role: "teacher" }))).toEqual([
      ["invite_code", "auth:validation.inviteCodeRequired"],
    ])
    expect(messages(registration({ role: "teacher", invite_code: "faculty-code" }))).toEqual([])
    expect(messages(registration({ role: "student" }))).toEqual([])
  })
})
