// What both browser-lab recorders do in the browser: sign in, open a page and
// know that the app is running on it.

import { assessPageNavigation } from "./lab-metrics-record.mjs"
import { loginBrowserContext, logoutOwnedBrowserSession } from "./visual-smoke-auth.mjs"

// Generous on purpose: a lab page loads under Slow 4G and a 4x slower CPU.
export const LAB_TIMEOUTS = Object.freeze({
  navigationMs: 90_000,
  hydrationMs: 90_000,
  actionMs: 30_000,
  settleMs: 10_000,
})

/** Only a signed-in user has this control, on the desktop and the mobile navbar. */
export const SIGNED_IN_SELECTOR = "#navbar-account-btn"

/** Set by the app once React has committed its provider tree (src/app/hydration.ts). */
export function isAppHydratedInPage() {
  return globalThis.__APP_HYDRATED === true
}

export function readLabCredentials(environment = process.env) {
  const email = environment.LAB_USER_EMAIL
  const password = environment.LAB_USER_PASSWORD
  if (!email && !password) return undefined
  if (!email || !password) {
    throw new Error("set both LAB_USER_EMAIL and LAB_USER_PASSWORD, or neither")
  }
  return { email, password }
}

export async function waitForHydration(page, { timeoutMs = LAB_TIMEOUTS.hydrationMs } = {}) {
  try {
    await page.waitForFunction(isAppHydratedInPage, null, { timeout: timeoutMs })
  } catch {
    throw new Error(`the page did not hydrate within ${timeoutMs} ms`)
  }
}

function assertArrived(page, response, origin, route) {
  const arrived = assessPageNavigation({
    expectedOrigin: origin,
    expectedPathname: new URL(route, origin).pathname,
    httpStatus: response?.status() ?? null,
    actualUrl: page.url(),
  })
  if (!arrived.ok) {
    throw new Error(`navigation to ${route} failed: ${arrived.reason}`)
  }
}

/**
 * Open `route` and return once the app runs on it. A signed-in page must also
 * show the account control, and a redirect after hydration is still a failure.
 */
export async function openLabPage(page, { origin, route, signedIn, timeouts = LAB_TIMEOUTS }) {
  const response = await page.goto(`${origin}${route}`, {
    waitUntil: "domcontentloaded",
    timeout: timeouts.navigationMs,
  })
  assertArrived(page, response, origin, route)
  await waitForHydration(page, { timeoutMs: timeouts.hydrationMs })
  if (signedIn) {
    try {
      await page
        .locator(SIGNED_IN_SELECTOR)
        .first()
        .waitFor({ state: "visible", timeout: timeouts.actionMs })
    } catch {
      throw new Error(`${route} does not show a signed-in user`)
    }
  }
  assertArrived(page, response, origin, route)
}

// The auth requests carry the password and the session: a redirect must not
// forward them anywhere, also not away from the loopback host.
function withoutRedirects(context) {
  const send = (method) => (url, options) =>
    context.request[method](url, { ...options, maxRedirects: 0 })
  return {
    cookies: (...args) => context.cookies(...args),
    request: { get: send("get"), post: send("post") },
  }
}

function redact(text, credentials) {
  return [credentials.password, credentials.email].reduce(
    (result, secret) => result.split(secret).join("[redacted]"),
    text
  )
}

/**
 * Sign the browser context in through the API, so the password never enters a
 * page, and confirm the session. Returns a function that signs out again.
 */
export async function signInLabUser({ context, origin, credentials }) {
  const client = withoutRedirects(context)
  let ownedSession
  let failure
  try {
    ;({ ownedSession } = await loginBrowserContext({ context: client, origin, ...credentials }))
    const me = await client.request.get(`${origin}/api/v1/users/me`)
    if (me.status() !== 200) {
      throw new Error(`/api/v1/users/me returned HTTP ${me.status()}`)
    }
  } catch (error) {
    failure = redact(String(error?.message), credentials)
  }
  const signOut = () =>
    logoutOwnedBrowserSession({ context: client, origin, session: ownedSession })
  // A refused run must not leave its session signed in.
  if (failure !== undefined && ownedSession) await signOutQuietly(signOut)
  // Thrown outside the catch, without a `cause`: a request log can quote what was sent.
  if (failure !== undefined) throw new Error(`sign-in failed: ${failure}`)
  return signOut
}

/** Sign out after a run without hiding the run's own result. */
export async function signOutQuietly(signOut, warn = (line) => process.stderr.write(line)) {
  if (!signOut) return
  try {
    await signOut()
  } catch {
    warn("[browser-lab] the lab session could not be signed out\n")
  }
}
