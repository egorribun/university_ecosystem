/**
 * TanStack Router canonical `search.redirect` parsing helper.
 *
 * Resolves the post-login redirect target from `search.redirect` URL parameter
 * (written by `_auth.tsx:47` beforeLoad on unauth-deflect via
 * `search: { redirect: location.href }`) into a safe same-origin pathname for
 * `navigate({ to: target })`.
 *
 * Background — race condition: writer-side at `_auth.tsx:47`
 * used TanStack canonical `search.redirect`, but reader-side at
 * `useLoginFlow.ts:71` used LEGACY React Router pattern
 * `useRouterState({ select: (s) => s.location.state })` → `state?.from?.pathname`.
 * Pattern mismatch meant `state.from` was always undefined (writer never set
 * it), so `redirectPath` defaulted to `/dashboard` regardless of the unauth
 * deep-link origin (e.g., `/events` → `/login?redirect=...` → `/dashboard`
 * instead of `/events`). Login.tsx + _public.tsx useEffects further hardcoded
 * `/dashboard` ignoring both patterns.
 *
 * Fix: unify on TanStack canonical `search.redirect` across all 3 consumers
 * via this helper. Returns `fallback` ("/dashboard" by default) for:
 *  - non-string / empty input
 *  - malformed URL (URL constructor throws)
 *  - cross-origin redirect (security — prevents open redirect attack vector)
 *
 * Accepts both absolute URLs (writer produces `location.href` = full URL) and
 * relative path-only strings (defensive for tests + future hand-written calls).
 *
 * @param redirect - raw search.redirect value from URL query string (URL-decoded by TanStack Router)
 * @param fallback - default pathname if redirect is invalid (default "/dashboard")
 * @returns safe same-origin pathname or fallback
 */
function hasUnsafeRedirectChars(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127 || character === "\\"
  })
}

const ENCODED_CONTROL_CHAR_PATTERN = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu
const ENCODED_LEADING_SLASH_OR_BACKSLASH_PATTERN = /^\/%(?:2f|5c|25(?:2f|5c))/iu
const AUTH_ROUTE_SEGMENTS = new Set(["login", "register", "forgot-password", "reset-password"])

function isSafeRedirectPathname(pathname: string): boolean {
  if (
    !pathname.startsWith("/") ||
    pathname.startsWith("//") ||
    ENCODED_LEADING_SLASH_OR_BACKSLASH_PATTERN.test(pathname) ||
    ENCODED_CONTROL_CHAR_PATTERN.test(pathname)
  ) {
    return false
  }
  try {
    const normalized = new URL(pathname, "https://redirect.invalid").pathname
    const decoded = decodeURIComponent(normalized)
    // Dot segments can leave a doubled slash in front (`/..//login`), which
    // reads as another host and hides the first segment from the check below.
    if (decoded.startsWith("//") || hasUnsafeRedirectChars(decoded)) return false
    const firstSegment = decoded.split("/")[1]!.toLowerCase()
    return !AUTH_ROUTE_SEGMENTS.has(firstSegment)
  } catch {
    return false
  }
}

export function resolveRedirectPath(redirect: unknown, fallback = "/dashboard"): string {
  // Reject non-string, empty, leading/trailing whitespace, raw control chars,
  // backslashes, and encoded control chars uniformly.
  if (
    typeof redirect !== "string" ||
    !redirect ||
    redirect !== redirect.trim() ||
    hasUnsafeRedirectChars(redirect) ||
    ENCODED_CONTROL_CHAR_PATTERN.test(redirect)
  ) {
    return fallback
  }

  // Relative path-only (e.g., "/events"); protocol-relative `//evil.com` and
  // encoded / double-encoded leading slash/backslash bypasses excluded.
  if (redirect.startsWith("/")) {
    const pathname = redirect.split(/[?#]/, 1)[0]!
    return isSafeRedirectPathname(pathname) ? redirect : fallback
  }

  // Absolute URL — verify http(s), no credentials, clean pathname, and same-origin
  try {
    const url = new URL(redirect)
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      !isSafeRedirectPathname(url.pathname)
    ) {
      return fallback
    }
    const expectedOrigin =
      typeof window !== "undefined" ? window.location.origin : globalThis.__ssrOriginGetter__?.()
    if (!expectedOrigin || url.origin !== expectedOrigin) {
      return fallback
    }
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return fallback
  }
}
