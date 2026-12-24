import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import test from "node:test"

import { requestUrl, sanitizeRequestTarget } from "./server-request-log.mjs"

test("access-log target strips query and fragment credentials", () => {
  const raw = "/oauth/callback?code=oauth-secret&state=csrf-secret#fragment-secret"
  const safe = sanitizeRequestTarget(raw)

  assert.equal(safe, "/oauth/callback")
  for (const secret of ["oauth-secret", "csrf-secret", "fragment-secret"]) {
    assert.equal(safe.includes(secret), false)
  }
})

test("access-log target redacts password-reset bearer tokens", () => {
  const rawToken = "reset-token-that-must-never-reach-loki"
  const safe = sanitizeRequestTarget(`/reset-password/${rawToken}?lang=ru`)

  assert.equal(safe, "/reset-password/[REDACTED]")
  assert.equal(safe.includes(rawToken), false)
})

test("access-log target preserves ordinary route diagnostics", () => {
  assert.equal(sanitizeRequestTarget("/dashboard"), "/dashboard")
  assert.equal(sanitizeRequestTarget(undefined), "/")
})

test("access-log redaction fails closed for malformed and separator-variant reset paths", () => {
  const marker = `synthetic-${randomUUID()}`
  const cases = [
    [`/reset-password//${marker}`, "/reset-password/[REDACTED]"],
    [`/reset-password/%2F/${marker}`, "/reset-password/[REDACTED]"],
    [`/reset-password%2/${marker}`, "[REDACTED]"],
  ]

  for (const [target, expected] of cases) {
    const safe = sanitizeRequestTarget(target)
    assert.equal(safe, expected)
    assert.equal(safe.includes(marker), false)
  }

  assert.equal(sanitizeRequestTarget("/assets/app%20bundle.js"), "/assets/app%20bundle.js")
})

test("access-log redaction never leaks reset tokens across query, case, or encoded delimiters", () => {
  const canary = `reset-canary-${randomUUID()}`
  const targets = [
    `/reset-password?token=${canary}&lang=ru`,
    `/reset-password/${canary}`,
    `/RESET-PASSWORD/${canary}`,
    `/reset-password%3Ftoken=${canary}`,
    `/reset-password%23legacy-token=${canary}`,
  ]

  for (const target of targets) {
    const safe = sanitizeRequestTarget(target)
    assert.equal(safe.includes(canary), false, `leaked canary for ${target}: ${safe}`)
  }
})

// No space, control character or line break: one request stays one log line.
const PRINTABLE_ASCII = /^[!-~]*$/u

test("access-log target never decodes control characters into the log line", () => {
  const safe = sanitizeRequestTarget("/a%0AGET%20/admin%20200%1B%5B2J%3F")

  assert.equal(safe, "/a%0AGET%20/admin%20200%1B%5B2J")
  assert.match(safe, PRINTABLE_ASCII)
  for (const target of ["/x%0D%0A%3Fq=1", "/reset-password%0A/tok", "/%1B%23x"]) {
    assert.match(sanitizeRequestTarget(target), PRINTABLE_ASCII, target)
  }
})

test("access-log redaction sees through repeated percent encoding", () => {
  const canary = `reset-canary-${randomUUID()}`
  const targets = [
    `/reset-password%253Ftoken=${canary}`,
    `/reset-password%25253Ftoken=${canary}`,
    `/reset-password%252F${canary}`,
    `/reset%252Dpassword/${canary}`,
    `/reset-password%253Ftoken=${canary}%25`,
    `/oauth/callback%253Fcode=${canary}`,
    `/oauth/callback%2523code=${canary}`,
    `/ru/reset-password/${canary}`,
  ]

  for (const target of targets) {
    const safe = sanitizeRequestTarget(target)
    assert.equal(safe.includes(canary), false, `leaked canary for ${target}: ${safe}`)
  }
  assert.equal(sanitizeRequestTarget("/search/100%25"), "/search/100%25")
  assert.equal(sanitizeRequestTarget("/reset-password-help"), "/reset-password-help")
})

test("a target with repeated leading slashes stays a path", () => {
  for (const target of [
    "//reset-password/canary",
    "///Reset-Password/canary",
    "/\\reset-password/canary",
  ]) {
    assert.match(requestUrl(target).pathname, /^\/reset-password\/canary$/iu)
    assert.equal(sanitizeRequestTarget(target), "/reset-password/[REDACTED]")
  }
  assert.equal(requestUrl(undefined).pathname, "/")
})
