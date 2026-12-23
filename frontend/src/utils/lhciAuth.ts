/**
 * @fileoverview The signed-in identity of the Lighthouse build.
 *
 * `VITE_LHCI=true` fakes a signed-in student so that protected pages render
 * their content. The public auth pages send a signed-in visitor to the
 * dashboard, so that build audits them signed out. Otherwise the server answers
 * `/login` with a 307 and the readiness warm-up never sees the page.
 *
 * The URL-state E2E build (`playwright.config.ts`) tests exactly that redirect,
 * so it sets `VITE_LHCI_SIGNED_IN_AUTH_PAGES=true` to stay signed in there.
 *
 * Every caller sits behind `import.meta.env.VITE_LHCI`, so ordinary builds drop
 * this module.
 */

// Matches the routes under `_public`; the router ignores case as well.
const SIGNED_OUT_PATH = /^\/(?:login|register|forgot-password|reset-password)(?:\/|$)/i

export function isLhciSignedOutPath(pathname: string): boolean {
  if (import.meta.env.VITE_LHCI_SIGNED_IN_AUTH_PAGES === "true") return false
  return SIGNED_OUT_PATH.test(pathname)
}

/**
 * The server decides from the request path and hands the answer to its render
 * as the auth hint; the browser reads its own address.
 */
export function isLhciSignedOutRender(
  pathname: string | undefined,
  ssrAuthHint: { isAuth: boolean } | undefined
): boolean {
  if (pathname === undefined) return ssrAuthHint?.isAuth === false
  return isLhciSignedOutPath(pathname)
}
