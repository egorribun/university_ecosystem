import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { URL } from "node:url"
import ts from "typescript"

const specUrl = new URL("./email-otp-mfa-login.live.spec.ts", import.meta.url)
const verificationSpecUrl = new URL("./email-otp-verification.live.spec.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)

const MFA_LOGIN_TEST_TITLE =
  "verified email OTP MFA is required and completes a fresh browser login"

const REQUIRED_MFA_ASSERTIONS = [
  "expect(verificationStart.status()).toBe(200)",
  "expect(emailVerification.status()).toBe(200)",
  "expect(enablementStart.status()).toBe(200)",
  "expect(enablementVerification.status()).toBe(200)",
  "expect(loginResponse.status()).toBe(202)",
  "expect(loginVerification.status()).toBe(200)",
  "test.setTimeout(180000)",
]

function unwrapParens(node) {
  let current = node
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

function isAlwaysTrueCondition(expr) {
  const node = unwrapParens(expr)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return isAlwaysFalseCondition(node.operand)
  }
  return false
}

function isAlwaysFalseCondition(expr) {
  const node = unwrapParens(expr)
  if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) {
    return true
  }
  if (ts.isNumericLiteral(node) && Number(node.text.replaceAll("_", "")) === 0) return true
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return isAlwaysTrueCondition(node.operand)
  }
  return false
}

function visitActiveNodes(root, visitor) {
  function visit(node) {
    if (ts.isIfStatement(node)) {
      if (isAlwaysFalseCondition(node.expression)) {
        if (node.elseStatement) visit(node.elseStatement)
        return
      }
      if (isAlwaysTrueCondition(node.expression)) {
        visit(node.expression)
        visit(node.thenStatement)
        return
      }
    }
    if (ts.isConditionalExpression(node)) {
      if (isAlwaysFalseCondition(node.condition)) {
        visit(node.whenFalse)
        return
      }
      if (isAlwaysTrueCondition(node.condition)) {
        visit(node.whenTrue)
        return
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      isAlwaysFalseCondition(node.left)
    ) {
      visit(node.left)
      return
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
      isAlwaysTrueCondition(node.left)
    ) {
      visit(node.left)
      return
    }
    visitor(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
}

function findTestCallbackBody(sourceFile, title) {
  let body = null
  visitActiveNodes(sourceFile, (node) => {
    if (body !== null || !ts.isCallExpression(node)) return
    if (!ts.isIdentifier(node.expression) || node.expression.text !== "test") return
    if (node.arguments.length < 2) return
    const firstArg = node.arguments[0]
    const callback = node.arguments[1]
    if (!ts.isStringLiteralLike(firstArg) || firstArg.text !== title) return
    if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
      body = callback.body
    }
  })
  return body
}

function assertionKey(call) {
  if (!ts.isPropertyAccessExpression(call.expression) || call.arguments.length !== 1) return null
  const methodName = call.expression.name.text
  const receiver = unwrapParens(call.expression.expression)
  const arg = unwrapParens(call.arguments[0])
  if (!ts.isNumericLiteral(arg)) return null
  const value = Number(arg.text.replaceAll("_", ""))

  if (ts.isIdentifier(receiver) && receiver.text === "test" && methodName === "setTimeout") {
    return `test.setTimeout(${value})`
  }
  if (methodName !== "toBe" || !ts.isCallExpression(receiver)) return null
  if (!ts.isIdentifier(receiver.expression) || receiver.expression.text !== "expect") return null
  if (receiver.arguments.length !== 1) return null
  const actual = unwrapParens(receiver.arguments[0])
  if (!ts.isCallExpression(actual) || actual.arguments.length !== 0) return null
  if (!ts.isPropertyAccessExpression(actual.expression)) return null
  if (actual.expression.name.text !== "status") return null
  const responseIdent = unwrapParens(actual.expression.expression)
  if (!ts.isIdentifier(responseIdent)) return null
  return `expect(${responseIdent.text}.status()).toBe(${value})`
}

function assertRequiredMfaAssertions(source, fileName = "email-otp-mfa-login.live.spec.ts") {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const body = findTestCallbackBody(sourceFile, MFA_LOGIN_TEST_TITLE)
  assert.ok(body !== null, "expected the active email OTP MFA login test callback")
  const found = new Set()
  visitActiveNodes(body, (node) => {
    if (!ts.isCallExpression(node)) return
    const key = assertionKey(node)
    if (key !== null) found.add(key)
  })
  for (const assertion of REQUIRED_MFA_ASSERTIONS) {
    assert.ok(found.has(assertion), `missing active requirement: ${assertion}`)
  }
}

test("email MFA operation observations retain the registered declaration and assertions", async () => {
  const spec = await readFile(specUrl, "utf8")
  assert.match(spec.split("\n")[377], /^test\("verified email OTP MFA/u)
  const operations = [...spec.matchAll(/beginOwnedMfaOperation\("([^"]+)"\)/gu)].map(
    (match) => match[1]
  )
  assert.deepEqual(operations, [
    "email-mfa-verification-start",
    "email-mfa-verification-accept",
    "email-mfa-enable-start",
    "email-mfa-enable-accept",
    "email-mfa-enabled-login",
    "email-mfa-enabled-login",
    "email-mfa-login-accept",
  ])
  assertRequiredMfaAssertions(spec)
})

test("MFA assertion check rejects commented, stringified, and unreachable assertions", () => {
  const target = "expect(loginVerification.status()).toBe(200)"
  const valid = [
    `test("${MFA_LOGIN_TEST_TITLE}", async () => {`,
    "  test.setTimeout(180_000)",
    "  expect(verificationStart.status()).toBe(200)",
    "  expect(emailVerification.status()).toBe(200)",
    "  expect(enablementStart.status()).toBe(200)",
    "  expect(enablementVerification.status()).toBe(200)",
    "  expect(loginResponse.status()).toBe(202)",
    `  ${target}`,
    "})",
  ].join("\n")
  assert.doesNotThrow(() => assertRequiredMfaAssertions(valid))
  assert.doesNotThrow(() => assertRequiredMfaAssertions(`// ${target}\n${valid}`))
  for (const [label, replacement] of [
    ["removed", ""],
    ["commented out", `// ${target}`],
    ["string literal", `void "${target}"`],
    ["if (false) branch", `if (false) { ${target} }`],
    ["if (!true) branch", `if (!true) { ${target} }`],
    ["if (true) else branch", `if (true) { void 0 } else { ${target} }`],
    ["false && guard", `false && ${target}`],
    ["false ternary branch", `false ? ${target} : undefined`],
    ["wrong status", "expect(loginVerification.status()).toBe(201)"],
  ]) {
    assert.throws(
      () => assertRequiredMfaAssertions(valid.replace(target, replacement)),
      { name: "AssertionError" },
      label
    )
  }
})

test("email OTP MFA login uses a live synthetic account without exposing challenge values", async () => {
  let spec
  try {
    spec = await readFile(specUrl, "utf8")
  } catch {
    assert.fail("a dedicated email-OTP MFA login live scenario must exist")
  }

  const config = await readFile(configUrl, "utf8")
  const requireMatch = (pattern, message, source = spec) => assert.ok(pattern.test(source), message)

  const expectedMfaChecks = [
    "email-mfa-register",
    "email-mfa-initial-login",
    "email-mfa-sibling-login",
    "email-mfa-verification-start",
    "email-mfa-verification-accept",
    "email-mfa-enable-start",
    "email-mfa-enable-accept",
    "email-mfa-enabled-login",
    "email-mfa-enabled-login",
    "email-mfa-login-resend-early",
    "email-mfa-login-accept",
  ]
  requireMatch(
    /import \{ reportLiveHttpStatus, reportLiveRateLimitRetry \} from ["']\.\/http-status-diagnostic/u,
    "MFA status and retry observations use the bounded diagnostic helper"
  )
  requireMatch(
    /const retryAfter = parseLiveRateLimitRetryAfter\(loginResponse\.headers\(\)\["retry-after"\]\)/u,
    "the reporter is fed only the parsed Retry-After seconds or null"
  )
  requireMatch(
    /reportLiveRateLimitRetry\(\s*testInfo\.project\.name\s*,\s*["']email-mfa-enabled-login["']\s*,\s*retryAfter/u,
    "MFA login retry diagnostics use the one closed label and parsed seconds"
  )
  requireMatch(
    /Math\.max\(0, Math\.min\(60_000, Math\.floor\(deadline - performance\.now\(\)\)\)\)/u,
    "remaining milliseconds are clamped to the parser's closed 0..60000 range"
  )
  requireMatch(
    /retryAfter === null \? ["']declined-header["'] : ["']declined-deadline["'][\s\S]*?boundedRetryRemainingMs\(testInfo, retryDecision\.deadlineAtMs\)/u,
    "an invalid header or initial deadline decline is reported without exposing header text"
  )
  requireMatch(
    /afterWait\.decision[\s\S]*?boundedRetryRemainingMs\(testInfo, afterWait\.deadlineAtMs\)/u,
    "a retry that no longer fits after the bounded wait is reported as declined"
  )
  requireMatch(
    /if \(responseTimeoutMs === null \|\| actionTimeoutMs === null\)[\s\S]*?throw new Error\("MFA login retry exhausted its bounded request budget"\)\s*\}\s*reportLiveRateLimitRetry\(\s*testInfo\.project\.name\s*,\s*["']email-mfa-enabled-login["']\s*,\s*retryAfter\s*,\s*["']retry["']\s*,\s*boundedRetryRemainingMs\(testInfo, afterWait\.deadlineAtMs\)\s*\)\s*const retryResponsePromise/u,
    "a retry decision is emitted only after both deadline checks and request-timeout validation"
  )
  requireMatch(
    /MFA_LOGIN_RETRY_REQUEST_BUDGET_MS = 20_000/u,
    "the retry request budget remains 20 seconds"
  )
  requireMatch(
    /MFA_LOGIN_RETRY_REMAINDER_RESERVE_MS = 100_000/u,
    "the cleanup reserve remains 100 seconds"
  )
  requireMatch(
    /expect\(loginResponse\.status\(\)\)\.toBe\(202\)/u,
    "MFA login still requires the final 202 response"
  )
  requireMatch(
    /expect\(earlyResendResponse\.status\(\)\)\.toBe\(429\)/u,
    "the early resend 429 remains a hard assertion"
  )
  assert.deepEqual(
    [
      ...spec.matchAll(
        /reportLiveHttpStatus\(\s*testInfo\.project\.name\s*,\s*["']([^"']+)["']\s*,\s*[A-Za-z]\w*\.status\(\)\s*\)/gu
      ),
    ].map((match) => match[1]),
    expectedMfaChecks,
    "each MFA stage reports only its real response status under a closed check label"
  )

  const verificationSpec = await readFile(verificationSpecUrl, "utf8")
  requireMatch(
    /import \{ reportAuthRegistrationFailure \} from ["']\.\/auth-notification-diagnostic["']/u,
    "email OTP registration failure telemetry uses the existing closed diagnostic helper",
    verificationSpec
  )
  requireMatch(
    /const registrationResponsePromise = page\.waitForResponse\([\s\S]*?const \[registrationClick, registrationResponse\] = await Promise\.allSettled\(\[\s*registerButton\.click\(\),\s*registrationResponsePromise,?\s*\]\)[\s\S]*?if \(registrationClick\.status === "rejected"\) \{\s*registrationPhase = "submit-click"\s*throw registrationClick\.reason\s*\}[\s\S]*?if \(registrationResponse\.status === "rejected"\) \{\s*registrationPhase = "response-wait"\s*throw registrationResponse\.reason\s*\}/u,
    "registration distinguishes click from response-wait failure and observes both outcomes",
    verificationSpec
  )
  requireMatch(
    /reportAuthRegistrationFailure\([\s\S]*?"email-otp"[\s\S]*?phase: registrationPhase[\s\S]*?requestObserved: registrationRequestObserved[\s\S]*?status: registrationStatus/u,
    "registration failure output contains only its closed phase and request/status state",
    verificationSpec
  )
  requireMatch(
    /expect\(registered\.ok\(\)\)\.toBe\(true\)/u,
    "registration continues to require a successful response",
    verificationSpec
  )
  const expectedVerificationChecks = [
    "email-otp-register",
    "email-otp-verification-start",
    "email-otp-verification-wrong-code",
    "email-otp-verification-wrong-code",
    "email-otp-verification-resend",
    "email-otp-verification-stale-code",
    "email-otp-verification-accept",
  ]
  requireMatch(
    /import\s*\{[^}]*\breportLiveHttpStatus\b[^}]*\}\s*from\s*["']\.\/http-status-diagnostic["']/u,
    "verification HTTP status observations use the bounded diagnostic helper",
    verificationSpec
  )
  assert.deepEqual(
    [
      ...verificationSpec.matchAll(
        /reportLiveHttpStatus\(\s*testInfo\.project\.name\s*,\s*["']([^"']+)["']\s*,\s*[A-Za-z]\w*\.status\(\)\s*\)/gu
      ),
    ].map((match) => match[1]),
    expectedVerificationChecks,
    "each verification stage reports only its real response status under a closed check label"
  )

  requireMatch(
    /test\.setTimeout\(150_000\)/u,
    "the OTP retry preserves the existing 150 second deadline",
    verificationSpec
  )
  requireMatch(
    /if \(rejected\.status\(\) === 429\)[\s\S]*?parseLiveRateLimitRetryAfter\(rejected\.headers\(\)\["retry-after"\]\)/u,
    "wrong-code retries are gated by the actual bounded Retry-After header",
    verificationSpec
  )
  requireMatch(
    /await waitForLiveRateLimitRetry\(retryAfter\)[\s\S]*?const afterWait = assessLiveRateLimitRetry/u,
    "the remaining slot budget is rechecked after waiting",
    verificationSpec
  )
  requireMatch(
    /const retryResponse = page\.waitForResponse\(verifyResponse,\s*\{\s*timeout: responseTimeoutMs,?\s*\}\)[\s\S]*?const retryAction = \(async \(\) => \{\s*await enterCode\(inputs, wrongCode, retryActionDeadlineAtMs\)[\s\S]*?await expect\(verifyButton\)\.toBeEnabled\(\{\s*timeout: retryActionTimeout\(retryActionDeadlineAtMs\),?\s*\}\)[\s\S]*?await verifyButton\.click\(\{\s*timeout: retryActionTimeout\(retryActionDeadlineAtMs\),?\s*\}\)[\s\S]*?Promise\.allSettled\(\[\s*retryResponse,\s*retryAction,?\s*\]\)/u,
    "the bounded retry shares one action deadline across input, enablement, and submission while awaiting its response",
    verificationSpec
  )
  requireMatch(
    /expect\(rejected\.status\(\)\)\.toBe\(400\)/u,
    "the retry remains required to be rejected as an invalid code",
    verificationSpec
  )
  requireMatch(
    /if \(staleCodeRejected\.status\(\) === 429\)[\s\S]*?reportLiveRateLimitRetry\([\s\S]*?"email-otp-verification-stale-code"[\s\S]*?parseLiveRateLimitRetryAfterForDiagnostic\(staleCodeRejected\.headers\(\)\["retry-after"\]\)[\s\S]*?"not-retried"[\s\S]*?expect\(staleCodeRejected\.status\(\)\)\.toBe\(400\)/u,
    "a stale-code 429 records only bounded Retry-After metadata and remains a hard failure",
    verificationSpec
  )
  requireMatch(/testDir:\s*["']\.\/tests\/e2e-live["']/u, "the live config owns this spec", config)
  requireMatch(/testMatch:\s*\/\.\*\\\.live\\\.spec\\\.ts\$\//u, "the spec is discoverable", config)
  requireMatch(
    /test\.use\(\{\s*trace:\s*["']off["'],\s*screenshot:\s*["']off["'],\s*video:\s*["']off["']/u,
    "email codes and MFA challenges are excluded from artifacts"
  )

  requireMatch(/randomUUID\(\)/u, "the test creates a unique synthetic user")
  requireMatch(/freshPassword\(\)/u, "the password is generated in memory")
  requireMatch(/stubBreachedPasswordLookup\(page\)/u, "password checks stay inside the live stand")
  requireMatch(/awaitNewCode\(/u, "verification and login codes come from the actual Mailpit sink")
  requireMatch(/mailFor\(/u, "Mailpit messages are addressed to the synthetic user")
  requireMatch(/mailText\(/u, "the OTP is read in memory from the owned Mailpit message")
  requireMatch(
    /\(\?:Verification code\|Код подтверждения\)/u,
    "only expected six-digit codes are parsed"
  )

  for (const endpoint of [
    "/auth/register",
    "/auth/mfa/email/verification/start",
    "/auth/mfa/email/enable",
    "/auth/mfa/verify",
    "/auth/login",
  ]) {
    requireMatch(
      new RegExp(`isApiResponse\\(["']${endpoint.replaceAll("/", "\\/")}['"]\\)`),
      `the test observes the real ${endpoint} endpoint`
    )
  }
  requireMatch(/\/settings\?tab=2/u, "email MFA is enabled through the real settings UI")
  requireMatch(
    /Verify email first|Сначала подтвердить почту/u,
    "the email is verified through its UI"
  )
  requireMatch(/Enable email codes|Включить коды по почте/u, "email MFA is enabled through its UI")
  requireMatch(/email_verified_at/u, "the verified address is confirmed from the live profile")
  const acceptedVerificationIndex = spec.indexOf("expect(emailVerification.status()).toBe(200)")
  const freshProfileReadIndex = spec.indexOf(
    'const verifiedProfileResponse = await page.request.get("/api/v1/users/me")'
  )
  assert.ok(
    acceptedVerificationIndex >= 0 && freshProfileReadIndex > acceptedVerificationIndex,
    "the fresh profile read follows the accepted email OTP response"
  )
  requireMatch(
    /expect\(verifiedProfileResponse\.status\(\)\)\.toBe\(200\)/u,
    "the fresh profile read must return HTTP 200"
  )
  requireMatch(/email_mfa_enabled_at/u, "MFA enablement is confirmed from the live profile")
  requireMatch(/methods\.some\([\s\S]*?email_otp/u, "login must actually require the email factor")
  requireMatch(
    /enterCode\(login\.page/u,
    "the login challenge is completed through the six-digit UI"
  )
  requireMatch(
    /login\.page\.getByRole\("heading",\s*\{\s*level:\s*3,\s*name:\s*\/Код из письма\|Email code\/iu\s*\}\)/u,
    "the OTP method heading is selected by its unique semantic level"
  )
  requireMatch(/toHaveURL\(\/\\\/dashboard\$\//u, "successful email-MFA login reaches the app")

  requireMatch(/newContext\(/u, "the MFA login starts in an isolated browser context")
  requireMatch(
    /createdUserId = await readOwnedResetUserId\(page\.request, ownedSessionOrigin\(\), account, 5_000\)/u,
    "cleanup identity comes from the authenticated exact owned account"
  )
  requireMatch(
    /createOwnedResetAccount\(testInfo\.project\.name, randomUUID\(\)\)/u,
    "the account uses the existing finite owned identity convention"
  )
  requireMatch(
    /v\.strictObject\(\{ status: v\.literal\("ok"\) \}\)/u,
    "registration preserves the anti-enumeration receipt"
  )
  requireMatch(
    /if \(!v\.safeParse\(RegistrationReceipt, registrationBody\)\.success\)/u,
    "a changed registration receipt fails closed"
  )
  requireMatch(
    /findOwnedResetUserId\(page\.request, ownedSessionOrigin\(\), account, 5_000\)/u,
    "cleanup resolves only the exact owned account even if initial login fails"
  )
  requireMatch(
    /knownUserId !== null && userId !== knownUserId/u,
    "cleanup rejects an identity mismatch"
  )
  requireMatch(
    /if \(registrationAttempted\)/u,
    "attempted registration triggers exact owned cleanup"
  )
  assert.equal(
    /registrationBody\.id/u.test(spec),
    false,
    "registration does not disclose account IDs"
  )
  const attemptIndex = spec.indexOf("registrationAttempted = true")
  const registrationClickIndex = spec.indexOf(
    'page.locator("#register-submit").click()',
    attemptIndex
  )
  assert.ok(
    attemptIndex >= 0 && registrationClickIndex > attemptIndex,
    "uncertain registration outcomes retain exact owned cleanup authority"
  )
  const receiptIndex = spec.indexOf("const registrationBody: unknown")
  const dashboardIndex = spec.indexOf(
    "await expect(page).toHaveURL(/\\/dashboard$/u)",
    receiptIndex
  )
  const identityIndex = spec.indexOf("createdUserId = await readOwnedResetUserId", receiptIndex)
  assert.ok(
    receiptIndex >= 0 && dashboardIndex > receiptIndex && identityIndex > dashboardIndex,
    "owned identity acquisition follows authenticated navigation"
  )
  requireMatch(/deleteOwnedAccount\(/u, "only this test-created account is deleted")
  requireMatch(/loginAs\(page,\s*["']admin["']\)/u, "cleanup uses the live admin role")
  requireMatch(/X-CSRF-Token/u, "account cleanup is CSRF protected")
  requireMatch(
    /encodeURIComponent\(createdId\)/u,
    "cleanup targets only the exact created identity"
  )
  requireMatch(/method:\s*["']DELETE["']/u, "cleanup uses the account-delete operation")
  requireMatch(/expect\(status\)\.toBe\(200\)/u, "cleanup confirms the owned account was removed")

  assert.equal(
    /console\.(?:log|info|warn|error)\s*\(/u.test(spec),
    false,
    "OTP, passwords, and MFA challenge state must not be logged"
  )
  assert.equal(
    /testInfo\.attach|page\.screenshot|recordHar|video:\s*["']on["']/u.test(spec),
    false,
    "runtime authentication values must not be attached to test artifacts"
  )
  assert.equal(
    /page\.route\(|routeWebSocket\(|\.fulfill\(/u.test(spec),
    false,
    "authentication endpoints and UI remain real"
  )
})
