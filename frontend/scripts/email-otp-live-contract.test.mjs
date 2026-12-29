import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { stripJsComments } from "./contract-ast.mjs"

const specPath = fileURLToPath(
  new URL("../tests/e2e-live/email-otp-verification.live.spec.ts", import.meta.url)
)
const configPath = fileURLToPath(new URL("../playwright.live.config.ts", import.meta.url))

test("email OTP live acceptance rejects wrong and replayed codes, and cleans up its own account", () => {
  const source = stripJsComments(readFileSync(specPath, "utf8"))
  const config = stripJsComments(readFileSync(configPath, "utf8"))

  assert.match(source, /\bconst\s+identity\s*=\s*randomUUID\(\)/u)
  assert.match(source, /\bconst\s+address\s*=\s*`live-email-otp-\$\{identity\}@university\.dev`/u)
  const emailCodeMatch = source.match(/\bconst\s+EMAIL_CODE\s*=\s*(\/[^/\n]+\/[a-z]*)/u)
  assert.ok(
    emailCodeMatch &&
      emailCodeMatch[1].includes("Verification code") &&
      emailCodeMatch[1].includes("Код подтверждения") &&
      emailCodeMatch[1].includes("\\d{6}"),
    "EMAIL_CODE must match Verification code, Код подтверждения, and six digits"
  )
  assert.match(source, /\bconst\s+wrongCode\b/u)
  assert.match(
    source,
    /expect\(rejected\.status\(\)\)\.toBe\(400\)/u,
    "must actively assert rejected.status() is 400"
  )
  assert.match(
    source,
    /expect\(verified\.status\(\)\)\.toBe\(200\)/u,
    "must actively assert verified.status() is 200"
  )
  assert.match(source, /\.waitForRequest\(verifyRequest\)/u)
  assert.match(source, /accepted\.postData\(\)/u)
  assert.match(
    source,
    /expect\(replayed\.status\)\.toBe\(400\)/u,
    "must actively assert replayed.status is 400"
  )
  assert.match(source, /credentials:\s*"same-origin"/u)
  assert.match(source, /"X-CSRF-Token"\s*:/u)
  assert.match(source, /\.email_verified_at\b/u)
  assert.match(
    source,
    /finally\s*\{[\s\S]*?loginAs\(cleanupPage,\s*"admin"\)[\s\S]*?cleanupPage\.evaluate\([\s\S]*?encodeURIComponent\(userId\)[\s\S]*?\},\s*createdUserId\)/u,
    "must clean up its own synthetic account in finally"
  )
  assert.doesNotMatch(
    source,
    /\bconsole\.(?:log|info|warn|error)\(/u,
    "must not log sensitive email OTP details"
  )

  const useBlock = config.match(/\buse:\s*\{([\s\S]*?)\}/u)
  assert.ok(useBlock, "playwright.live.config.ts must define a use block")
  for (const [option, pattern] of [
    ["trace", /\btrace:\s*"off"/u],
    ["screenshot", /\bscreenshot:\s*"off"/u],
    ["video", /\bvideo:\s*"off"/u],
  ]) {
    assert.match(useBlock[1], pattern, `playwright.live.config.ts must set ${option} to "off"`)
  }
})

test("email OTP live acceptance proves resend rotation invalidates the prior code", () => {
  const source = stripJsComments(readFileSync(specPath, "utf8"))

  assert.match(source, /\.resend_available_at\b/u)
  for (const [helper, pattern] of [
    ["waitUntilResendAvailable", /\bawait\s+waitUntilResendAvailable\s*\(/u],
    ["awaitNewMail", /\bawait\s+awaitNewMail\s*\(/u],
  ]) {
    assert.match(source, pattern, `must call ${helper}`)
  }
  assert.match(source, /\/Отправить новый код\|Send a new code\//u)
  assert.match(
    source,
    /expect\(staleCodeRejected\.status\(\)\)\.toBe\(400\)/u,
    "must actively assert staleCodeRejected.status() is 400"
  )
  assert.match(source, /\bconst\s+rotatedCode\b/u)
  assert.match(source, /\.revision\b/u)
})
