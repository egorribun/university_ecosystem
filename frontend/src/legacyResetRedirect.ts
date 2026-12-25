const CANONICAL_RESET_PATH = "/reset-password"
const LEGACY_RESET_PATH_PATTERN = /^\/reset-password\/([^/]+)$/u

/**
 * Caddy's `path` matcher, which selects the query form, compares the decoded
 * path without regard to letter case. A path it cannot decode matches nothing.
 */
function isCanonicalResetPath(path: string): boolean {
  try {
    return decodeURIComponent(path).toLowerCase() === CANONICAL_RESET_PATH
  } catch {
    return false
  }
}

/**
 * Resolve a legacy password-reset URL carrying a token in the query string or
 * path segment into the relative fragment transit URL, matching Caddy's
 * `@legacy_reset_query` and `@legacy_reset_path` redirects.
 */
export function resolveLegacyResetRedirectLocation(url: URL): string | null {
  let token: string | null = null
  // Caddy merges repeated slashes before either matcher.
  const path = url.pathname.replace(/\/{2,}/gu, "/")
  if (isCanonicalResetPath(path)) {
    const queryToken = url.searchParams.get("token")
    token = queryToken !== null && queryToken !== "" ? queryToken : null
  } else {
    const match = LEGACY_RESET_PATH_PATTERN.exec(path)
    const raw = match?.[1]
    if (raw !== undefined) {
      try {
        token = decodeURIComponent(raw)
      } catch {
        token = raw
      }
    }
  }

  if (token === null) {
    return null
  }

  return `${CANONICAL_RESET_PATH}#legacy-token=${encodeURIComponent(token)}`
}

/**
 * Build a 302 no-store, no-referrer response for legacy reset URLs, or return
 * null when the request should proceed to normal SSR handling.
 */
export function createLegacyResetRedirectResponse(url: URL): Response | null {
  const location = resolveLegacyResetRedirectLocation(url)
  if (location === null) {
    return null
  }

  return new Response(null, {
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  })
}
