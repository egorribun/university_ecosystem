/**
 * What must not leave the browser in an error report or a trace: the words a
 * person searched for, which sit in the address of the page and of the request
 * (the names match app/core/middleware/search_privacy.py), and the one-time
 * secret of a mailed password reset or e-mail change link.
 */
// An apostrophe does not end a value: encodeURIComponent and axios send it as it is.
const PARAMETER = /((?:^|[?&])(?:q|search|query|full_name|location|loc)=)[^&#\s"]*/gi
// A sign-in redirect carries the address it returns to, percent-encoded, at
// times more than once (up to four times here). The "=" may have stayed as it is.
const ENCODED_PARAMETER =
  /(%(?:25){0,3}(?:3F|26)(?:q|search|query|full_name|location|loc)(?:%(?:25){0,3}3D|=))(?:(?!%26|%23)[^&#\s"])*/gi
// The secret travels in the fragment. A link sent earlier has it in the query,
// and the oldest reset links have it as a part of the path.
const LINK_TOKEN = /((?:^|[?&#])(?:legacy-)?token=)[^&#\s"]*/gi
const ENCODED_LINK_TOKEN =
  /(%(?:25){0,3}(?:3F|26|23)(?:legacy-)?token(?:%(?:25){0,3}3D|=))(?:(?!%26|%23)[^&#\s"])*/gi
const PATH_TOKEN = /(reset-password(?:\/|%(?:25){0,3}2F))[^/?#&%\s"']+/gi
// The engine keeps a stack entry for every character of an encoded value and
// throws on a few million, so a longer text is cut: the rest is not reported.
const LIMIT = 64 * 1024

export function hideSearchText(value: string): string {
  const hidden = value
    .slice(0, LIMIT)
    .replace(PARAMETER, "$1REDACTED")
    .replace(ENCODED_PARAMETER, "$1REDACTED")
    .replace(LINK_TOKEN, "$1REDACTED")
    .replace(ENCODED_LINK_TOKEN, "$1REDACTED")
    .replace(PATH_TOKEN, "$1REDACTED")
  return value.length > LIMIT ? `${hidden}[TRUNCATED]` : hidden
}

/**
 * A copy of the value with those words and secrets hidden in every string. Only
 * arrays and plain objects are walked: the application may still hold the
 * originals, so nothing is changed in place.
 */
function withoutSearchText(value: unknown, copies: Map<object, unknown>): unknown {
  if (typeof value === "string") return hideSearchText(value)
  if (typeof value !== "object" || value === null) return value
  const known = copies.get(value)
  if (known !== undefined) return known

  if (Array.isArray(value)) {
    const list: unknown[] = []
    copies.set(value, list)
    for (const item of value) list.push(withoutSearchText(item, copies))
    return list
  }

  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  const record = {}
  copies.set(value, record)
  const entries = Object.entries(value).map(
    ([name, item]) => [name, withoutSearchText(item, copies)] as const
  )
  return Object.assign(record, Object.fromEntries(entries))
}

export function hideSearchTextInEvent<T>(event: T): T {
  return withoutSearchText(event, new Map()) as T
}
