import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { URL } from "node:url"
import test from "node:test"
import { runInNewContext } from "node:vm"

import { parse } from "@babel/parser"

const specUrl = new URL("./profile-csrf.live.spec.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)
const profilePageUrl = new URL("../../src/pages/settings/hooks/useProfileForm.ts", import.meta.url)
const apiClientUrl = new URL("../../src/api/client.ts", import.meta.url)
const usersApiUrl = new URL("../../../app/api/users.py", import.meta.url)
const csrfMiddlewareUrl = new URL("../../../app/core/csrf.py", import.meta.url)
const fixtureUrl = new URL("./fixtures.ts", import.meta.url)

test("live profile mutation proves CSRF rejection and the real UI path", async () => {
  let spec
  try {
    spec = await readFile(specUrl, "utf8")
  } catch {
    assert.fail("the live profile CSRF browser scenario must exist")
  }
  const [config, profilePage, apiClient, usersApi, csrfMiddleware, fixtures] = await Promise.all([
    readFile(configUrl, "utf8"),
    readFile(profilePageUrl, "utf8"),
    readFile(apiClientUrl, "utf8"),
    readFile(usersApiUrl, "utf8"),
    readFile(csrfMiddlewareUrl, "utf8"),
    readFile(fixtureUrl, "utf8"),
  ])

  assert.match(usersApi, /@users_router\.put\(\s*["']\/me["']/u)
  assert.match(profilePage, /api\.put<User>\(["']\/users\/me["']/u)
  assert.match(apiClient, /xsrfCookieName:\s*["']csrf_token["']/u)
  assert.match(apiClient, /xsrfHeaderName:\s*["']X-CSRF-Token["']/u)
  assert.match(apiClient, /export const ensureCsrfCookie/u)
  assert.match(apiClient, /fetch\(["']\/api\/v1\/auth\/csrf-cookie["']/u)
  assert.match(apiClient, /await ensureCsrfCookie\(\)/u)
  assert.match(csrfMiddleware, /if not cookie_token or not header_token/u)
  assert.match(
    csrfMiddleware,
    /if not _compare_digest_ascii\(cookie_token, header_token\):[\s\S]*?await _reject_csrf\(scope, receive, send\)\s+return/u
  )
  assert.match(
    csrfMiddleware,
    /def _compare_digest_ascii\(left: str, right: str\) -> bool:[\s\S]*?if not left\.isascii\(\) or not right\.isascii\(\):\s+return False\s+return secrets\.compare_digest\(left, right\)/u
  )
  assert.match(
    csrfMiddleware,
    /if self\._signed:[\s\S]*?if not _verify_signed_token\(cookie_token, session_id, self\._hmac_key\):[\s\S]*?await _reject_csrf/u,
    "matching but forged cookie/header proof still fails the signed-token check"
  )

  assert.match(spec, /authenticated profile update rejects missing and invalid CSRF proof/u)
  assert.match(spec, /crypto\.randomUUID\(\)/u)
  assert.match(spec, /freshPassword\(\)/u)
  assert.match(spec, /await page\.goto\(["']\/register["']\)/u)
  assert.match(spec, /registrationAttempted = true/u)
  assert.match(spec, /loginWith\(page, email, password\)/u)
  assert.match(spec, /cookieNames\).*toContain\(["']access_token_v2["']\)/u)
  assert.match(spec, /cookieNames\).*toContain\(["']csrf_token["']\)/u)
  // Pinned order: profile settled -> CSRF cookie cleared -> bootstrap observed -> save.
  const profileSettled = spec.indexOf("const profileSettled = page.waitForResponse(")
  const profileHydrated = spec.indexOf("await expect(nameInput).toHaveValue(initialName)")
  const csrfCookieClear = spec.indexOf('await page.context().clearCookies({ name: "csrf_token" })')
  const bootstrapRegistered = spec.indexOf("waitForCsrfCookieBootstrap(page, waitAbort.signal)")
  const bootstrapStatus = spec.search(/expect\(\s*csrfBootstrapResponse\.status\(\)/u)
  const saveClick = spec.indexOf('getByRole("button", { name: "СОХРАНИТЬ", exact: true }).click()')
  const saveRequestCheck = spec.indexOf("saveRequest.postDataJSON()")
  assert.ok(profileSettled >= 0, "the signed-in profile refresh is awaited before the draft")
  assert.ok(
    profileHydrated > profileSettled,
    "the editor shows the seeded name after the refresh settles"
  )
  assert.ok(
    csrfCookieClear > profileHydrated,
    "the CSRF cookie is cleared only after the profile settles"
  )
  // Any backend response to a request sent without the cookie issues a new one, so
  // the cookie is removed only after the draft, right before the click.
  const draftTyped = spec.indexOf("await nameInput.fill(acceptedName)")
  assert.ok(
    draftTyped > profileHydrated && csrfCookieClear > draftTyped,
    "the CSRF cookie is removed after the draft is typed"
  )
  assert.ok(
    bootstrapRegistered > csrfCookieClear,
    "the bootstrap wait is registered after the cookie is cleared"
  )
  assert.ok(
    saveClick > bootstrapRegistered,
    "the save click happens after the bootstrap wait is registered"
  )
  assert.ok(bootstrapStatus > saveClick, "the bootstrap response is asserted after the click")
  assert.ok(saveRequestCheck > bootstrapStatus, "the PUT is checked after the bootstrap")
  assert.match(
    spec,
    /expect\(requestOrder, "the CSRF bootstrap completes before the profile save"\)\.toEqual\(\[\s*"csrf-cookie",\s*"save",?\s*\]\)/u
  )
  assert.match(spec, /const waitForCsrfCookieBootstrap = \(page: Page, signal: AbortSignal\) =>/u)
  assert.match(spec, /response\.request\(\)\.method\(\) === "GET",\s*\{ signal \}\s*\)/u)
  assert.match(spec, /waitForProfileUpdate\(page, waitAbort\.signal\)/u)
  assert.match(spec, /\.finally\(\(\) => waitAbort\.abort\(\)\)/u)
  assert.match(
    spec,
    /expect\(\s*csrfBootstrapResponse\.status\(\),\s*"the UI reacquires the CSRF cookie before saving"\s*\)\.toBe\(\s*200\s*\)/u
  )
  assert.match(spec, /full_name: acceptedName/u)
  assert.match(spec, /saveRequest\.headers\(\)\["x-csrf-token"\]/u)
  assert.match(spec, /credentials:\s*["']same-origin["']/u)
  assert.match(spec, /missing CSRF header/u)
  assert.match(spec, /invalid signed CSRF proof/u)
  assert.match(spec, /expect\(missingCsrfStatus,[^\n]*\.toBe\(403\)/u)
  assert.match(spec, /expect\(invalidCsrfAttempt\.status,[^\n]*\.toBe\(403\)/u)
  assert.match(spec, /expect\(\s*invalidCsrfAttempt\.proofMatchesCookie,[\s\S]*?\.toBe\(true\)/u)
  assert.match(spec, /const forgedToken = `\$\{csrfToken\}\.invalid`/u)
  assert.match(spec, /"X-CSRF-Token": forgedToken/u)
  assert.match(spec, /document\.cookie = `csrf_token=/u)
  assert.match(spec, /document\.cookie = `csrf_token=; Max-Age=0;/u)
  assert.match(
    spec,
    /const missingCookieResponse = await fetch\([\s\S]*?"X-CSRF-Token": csrfToken/u
  )
  assert.match(spec, /missingCookieStatus: missingCookieResponse\.status/u)
  assert.match(spec, /expect\(\s*invalidCsrfAttempt\.missingCookieStatus,[\s\S]*?\.toBe\(403\)/u)
  assert.match(
    spec,
    /expect\(\s*invalidCsrfAttempt\.cookieClearedAfterRejectedRequest,[\s\S]*?\.toBe\(true\)/u
  )
  assert.match(
    spec,
    /expect\(\s*invalidCsrfAttempt\.invalidProofCookieMatchesSubmittedProof,[\s\S]*?\.toBe\(true\)/u
  )
  const invalidProofResponse = spec.indexOf('const response = await fetch("/api/v1/users/me"')
  const invalidProofObservation = spec.indexOf(
    "const cookieAfterInvalidProofResponse = document.cookie",
    invalidProofResponse
  )
  const invalidProofCleanup = spec.indexOf(
    "document.cookie = `csrf_token=; Max-Age=0;",
    invalidProofObservation
  )
  assert.ok(invalidProofResponse >= 0, "the forged-proof request exists")
  assert.ok(
    invalidProofObservation > invalidProofResponse && invalidProofObservation < invalidProofCleanup,
    "the first rejected response is observed before deleting its cookie"
  )
  const rejectedWrites = [
    ...spec.matchAll(
      /expect\(\(await readOwnerProfile\(page\)\)\.full_name\)\.toBe\(initialName\)/gu
    ),
  ].map(({ index }) => index ?? -1)
  assert.equal(rejectedWrites.length, 2, "each rejected mutation is followed by an owner API read")
  const missingStatusCheck = spec.indexOf(
    'expect(missingCsrfStatus, "missing CSRF header is rejected")'
  )
  const invalidAttemptCheck = spec.indexOf(
    'expect(invalidCsrfAttempt.status, "invalid signed CSRF proof is rejected")'
  )
  const profileEditorEntry = spec.indexOf('await page.goto("/settings?edit=1")')
  assert.ok(
    rejectedWrites[0] > missingStatusCheck && rejectedWrites[0] < invalidAttemptCheck,
    "the owner profile is read after missing-proof rejection"
  )
  assert.ok(
    rejectedWrites[1] > invalidAttemptCheck && rejectedWrites[1] < profileEditorEntry,
    "the owner profile is read after forged-proof rejection and before normal UI recovery"
  )
  assert.match(spec, /getByLabel\(["']Имя["']/u)
  assert.match(spec, /getByRole\(["']button["'],\s*\{\s*name:\s*["']СОХРАНИТЬ["']/u)
  assert.match(spec, /the normal same-origin UI mutation succeeds/u)
  assert.match(spec, /waitForResponse/u)
  assert.match(spec, /page\.request\.get\(["']\/api\/v1\/users\/me["']\)/u)
  assert.match(spec, /loginAs\(adminPage,\s*["']admin["']\)/u)
  assert.match(spec, /entry\.email === email/u)
  assert.ok(
    spec.includes("fetch(`/api/v1/users/${encodeURIComponent(userId)}`"),
    "cleanup must delete only the exact generated account id"
  )
  assert.match(spec, /headers:\s*\{\s*["']X-CSRF-Token["']:\s*csrfToken\s*\}/u)
  assert.doesNotMatch(spec, /routeWebSocket|vi\.mock|page\.route/u)
  assert.match(spec, /stubBreachedPasswordLookup\(page\)/u)
  assert.equal((fixtures.match(/page\.route\(/gu) ?? []).length, 1)
  assert.match(fixtures, /await page\.route\(["']https:\/\/api\.pwnedpasswords\.com\/\*\*["']/u)
  assert.match(config, /testMatch:\s*\/\.\*\\\.live\\\.spec\\\.ts\$\//u)
})

test("the invalid-signature 403 cookie snapshot precedes cleanup and detects replacement", async () => {
  const source = await readFile(specUrl, "utf8")
  const syntax = parse(source, { sourceType: "module", plugins: ["typescript"] })
  const findNodes = (node, predicate) => {
    if (!node || typeof node !== "object") return []
    if (Array.isArray(node)) return node.flatMap((entry) => findNodes(entry, predicate))
    return [
      ...(predicate(node) ? [node] : []),
      ...Object.values(node).flatMap((entry) => findNodes(entry, predicate)),
    ]
  }
  const attempts = findNodes(
    syntax,
    (node) => node.type === "VariableDeclarator" && node.id?.name === "invalidCsrfAttempt"
  )
  assert.equal(attempts.length, 1)
  const callback = attempts[0].init?.argument.arguments[0]
  assert.equal(callback?.type, "ArrowFunctionExpression")
  const statements = callback.body.body
  const observationIndex = statements.findIndex(
    (statement) =>
      statement.type === "VariableDeclaration" &&
      statement.declarations.some(
        (declaration) => declaration.id?.name === "cookieAfterInvalidProofResponse"
      )
  )
  assert.ok(observationIndex >= 0, "the invalid-signature 403 cookie is observed")
  const observation = statements[observationIndex]
  const cleanup = statements[observationIndex + 1]
  assert.equal(cleanup?.type, "ExpressionStatement")
  assert.equal(cleanup.expression?.type, "AssignmentExpression")
  assert.equal(cleanup.expression.left?.object?.name, "document")
  assert.equal(cleanup.expression.left?.property?.name, "cookie")

  const callbackSource = source.slice(callback.start, callback.end)
  const cleanupBeforeObservation =
    source.slice(callback.start, observation.start) +
    source.slice(cleanup.start, cleanup.end) +
    source.slice(observation.end, cleanup.start) +
    source.slice(observation.start, observation.end) +
    source.slice(cleanup.end, callback.end)

  const simulate = async (callbackText, setCookieOnFirstRejection) => {
    const cookies = new Map([["csrf_token", "initial-csrf-token"]])
    const document = {
      get cookie() {
        return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ")
      },
      set cookie(value) {
        const [pair, ...attributes] = value.split(";")
        const separator = pair.indexOf("=")
        const name = pair.slice(0, separator)
        const cookieValue = pair.slice(separator + 1)
        if (attributes.some((attribute) => attribute.trim() === "Max-Age=0")) {
          cookies.delete(name)
        } else {
          cookies.set(name, cookieValue)
        }
      },
    }
    let requestCount = 0
    const fetch = async () => {
      requestCount += 1
      if (requestCount === 1 && setCookieOnFirstRejection) {
        document.cookie = `csrf_token=${encodeURIComponent("response-cookie")}; Path=/; SameSite=Lax`
      }
      return { status: 403 }
    }
    const evaluate = runInNewContext(`(${callbackText})`, {
      document,
      fetch,
      location: { protocol: "http:" },
    })
    return evaluate("Synthetic CSRF profile")
  }

  const baseline = await simulate(callbackSource, false)
  assert.equal(baseline.invalidProofCookiePresentAfterRejectedRequest, true)
  assert.equal(baseline.invalidProofCookieMatchesSubmittedProof, true)

  const injected = await simulate(callbackSource, true)
  assert.equal(injected.invalidProofCookiePresentAfterRejectedRequest, true)
  assert.equal(injected.invalidProofCookieMatchesSubmittedProof, false)

  const reordered = await simulate(cleanupBeforeObservation, true)
  assert.equal(reordered.invalidProofCookiePresentAfterRejectedRequest, false)
  assert.equal(
    reordered.invalidProofCookiePresentAfterRejectedRequest === false,
    true,
    "the old no-cookie check would falsely pass after cleanup"
  )
})
