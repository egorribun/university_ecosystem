// A percent escape wrapped in any number of further "%25" layers.
const NESTED_PERCENT_ENCODING = /%(?:25)*([0-9a-f]{2})/giu
// An encoded "?" or "#", however often it was encoded again.
const ENCODED_DELIMITER = /%(?:25)*(?:3f|23)/iu

/**
 * Build the URL of an incoming request. A target that starts with repeated
 * slashes is a path: the URL parser would read its first segment as a host and
 * drop it, so `//reset-password/<token>` would become `/<token>`.
 */
export function requestUrl(requestTarget) {
  return new URL((requestTarget ?? "/").replace(/^[/\\]{2,}/u, "/"), "http://request.local")
}

/**
 * Return a safe request path for access logs.
 *
 * Query strings and fragments can contain OAuth codes or other credentials,
 * while reset-password uses a bearer token in the path itself. Access logs
 * must retain route-level diagnostics without persisting either value.
 */
export function sanitizeRequestTarget(requestTarget) {
  let pathname
  try {
    pathname = requestUrl(requestTarget).pathname
  } catch {
    return "[REDACTED]"
  }

  let decodedPath
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    return "[REDACTED]"
  }

  // The decoded form only decides what to hide. It never reaches the log: a
  // decoded newline or escape sequence would let a client write its own lines.
  const segments = decodedPath
    .replace(NESTED_PERCENT_ENCODING, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean)
  const resetPasswordIndex = segments.findIndex(
    (segment) => segment.split(/[?#]/u, 1)[0].toLowerCase() === "reset-password"
  )
  if (resetPasswordIndex < 0) return pathname.split(ENCODED_DELIMITER, 1)[0]

  return resetPasswordIndex + 1 < segments.length ? "/reset-password/[REDACTED]" : "/reset-password"
}
