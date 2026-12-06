import * as v from "valibot"
import { describe, expect, it } from "vitest"

import { hasReservedEmailDomain, registerSchema } from "@/features/auth/schemas"

const ACCEPTED = "long-enough-1"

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
    const longest = "x".repeat(200)
    const tooLong = "x".repeat(201)

    expect(messages(registration({ password: longest, confirmPassword: longest }))).toEqual([])
    expect(messages(registration({ password: tooLong, confirmPassword: tooLong }))).toEqual([
      ["password", "auth:fieldErrors.password.tooLong"],
    ])
  })
})
