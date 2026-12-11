const DUMMY_BASE = "http://internal.placeholder"
const SAFE_DATA_IMAGE_PREFIX = /^image\/(?:avif|gif|jpeg|jpg|png|webp);base64,/i
const BASE64_PAYLOAD_PATTERN = /^[a-z0-9+/]+={0,2}$/i
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):/i
const ALLOWED_MEDIA_SCHEMES = new Set(["http:", "https:", "blob:", "data:"])
const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "blob:", "mailto:", "tel:"])

const stripDummyBase = (url: URL): string => url.toString().slice(DUMMY_BASE.length)

const encodeHtmlUrlMetachars = (value: string): string =>
  value.replaceAll("<", "%3C").replaceAll(">", "%3E").replaceAll('"', "%22").replaceAll("'", "%27")

// eslint-disable-next-line security/detect-unsafe-regex -- linear pattern, no backtracking risk
const hasProtocol = (value: string) => /^(?:https?:)?\/\//i.test(value)

const stripControlAndWhitespace = (value: string): string =>
  Array.from(value)
    .filter((char) => {
      const code = char.charCodeAt(0)
      return code > 0x1f && code !== 0x7f && !/\s/.test(char)
    })
    .join("")

const isSafeDataImagePathname = (pathname: string): boolean => {
  const match = SAFE_DATA_IMAGE_PREFIX.exec(pathname)
  if (!match) return false
  const compactPayload = stripControlAndWhitespace(pathname.slice(match[0].length))
  return BASE64_PAYLOAD_PATTERN.test(compactPayload)
}

export function resolveMediaUrl(
  raw?: string,
  origin = import.meta.env.VITE_BACKEND_ORIGIN
): string {
  if (!raw) return ""
  const trimmed = String(raw).trim()
  if (!trimmed) return ""
  const compact = stripControlAndWhitespace(trimmed)
  if (!compact) return ""

  // Reject protocol-relative and backslash-authority forms (e.g. //evil.com, /\evil.com)
  if (/^[/\\]{2}/.test(compact)) {
    return ""
  }

  const schemeMatch = SCHEME_PATTERN.exec(compact)
  if (schemeMatch) {
    const protocol = `${schemeMatch[1]!.toLowerCase()}:`
    if (!ALLOWED_MEDIA_SCHEMES.has(protocol)) {
      return ""
    }
    if (protocol === "data:") {
      return isSafeDataImagePathname(compact.slice("data:".length)) ? trimmed : ""
    }
    if (protocol === "http:" || protocol === "https:") {
      try {
        const parsed = new URL(trimmed)
        if (parsed.username || parsed.password) return ""
      } catch {
        return ""
      }
    }
  }

  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`
  const needsPrefix =
    withLeadingSlash.startsWith("/static/") ||
    withLeadingSlash.startsWith("/media/") ||
    withLeadingSlash.startsWith("/api/v1/chats/") ||
    withLeadingSlash.startsWith("/api/v1/events/")

  // Absolute and blob: URLs (and "") never carry one of
  // these backend prefixes, so they are returned unchanged here too.
  if (!needsPrefix) {
    return trimmed
  }

  // An empty origin keeps the path relative (nginx proxy).
  const normalizedOrigin = (origin?.trim() ?? "").replace(/\/+$/, "")
  return `${normalizedOrigin}${withLeadingSlash}`
}

/** The image-proxy path of a local static/media or already proxied image, else null. */
function toImageProxyPath(raw: string): string | null {
  const trimmed = raw.trim()
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`
  if (withLeadingSlash.startsWith("/api/v1/img/")) {
    return withLeadingSlash.replace("/api/v1/img/", "/")
  }
  if (withLeadingSlash.startsWith("/static/") || withLeadingSlash.startsWith("/media/")) {
    return withLeadingSlash
  }
  return null
}

/** Whether the existing proxy resolver can apply a width to this source. */
export function supportsImageProxyWidth(raw: string): boolean {
  return toImageProxyPath(raw) !== null
}

export function resolveProxyImageUrl(
  raw?: string,
  width?: number,
  origin = import.meta.env.VITE_BACKEND_ORIGIN
): string {
  // Empty input, blob: and absolute URLs never map to a proxy path.
  const proxyPath = raw ? toImageProxyPath(raw) : null
  if (proxyPath === null) {
    return resolveMediaUrl(raw, origin)
  }

  // Empty origin means use relative paths (nginx proxy)
  const base = (origin?.trim() ?? "").replace(/\/+$/, "")
  const url = new URL(`${base}/api/v1/img${proxyPath}`, DUMMY_BASE)
  if (width) {
    url.searchParams.set("w", String(width))
  }

  // Return absolute URL or path-relative depending on origin presence
  return url.origin === DUMMY_BASE ? stripDummyBase(url) : url.toString()
}

export function addVersionParam(url?: string, version?: string | number | null): string {
  if (!url) return ""
  if (version === undefined || version === null || version === "") return url
  const value = String(version)

  try {
    const parsed = new URL(url, DUMMY_BASE)
    parsed.searchParams.set("_v", value)
    if (hasProtocol(url)) {
      return parsed.toString()
    }
    return parsed.origin === DUMMY_BASE ? stripDummyBase(parsed) : parsed.toString()
  } catch {
    const separator = url.includes("?") ? "&" : "?"
    return `${url}${separator}_v=${encodeURIComponent(value)}`
  }
}

/**
 * Sanitize a URL to prevent XSS attacks (javascript:, vbscript:, data:html).
 * Allows http, https, blob, mailto, tel, data:image.
 */
export function sanitizeUrl(url: string): string | null {
  const trimmed = typeof url === "string" ? url.trim() : ""
  if (!trimmed) return null
  try {
    // If it's a relative URL, we need a base to parse it
    const base = typeof window !== "undefined" ? window.location.origin : DUMMY_BASE
    const parsed = new URL(trimmed, base)
    const protocol = parsed.protocol.toLowerCase()

    // Only allow safe protocols: http, https, blob, mailto, tel, and data:image/*.
    // Everything else, including javascript: and vbscript:, is rejected.
    if (protocol === "data:") {
      // Allow only safe raster base64 data images (blocks SVG/XSS and non-image MIME types)
      if (!isSafeDataImagePathname(parsed.pathname)) {
        return null
      }
    } else if (!ALLOWED_URL_PROTOCOLS.has(protocol)) {
      return null
    }

    if (parsed.username || parsed.password) {
      return null
    }

    // Return a normalized, sanitized URL string. For relative URLs we strip the dummy base.
    const normalized =
      base === DUMMY_BASE && !hasProtocol(trimmed) && parsed.origin === DUMMY_BASE
        ? stripDummyBase(parsed)
        : parsed.toString()
    return encodeHtmlUrlMetachars(normalized)
  } catch {
    // If parsing fails, treat URL as unsafe
    return null
  }
}
