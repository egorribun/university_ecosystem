import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

const originalEnv = { ...import.meta.env }

const setEnv = (key: string, value: unknown) => {
  const env = import.meta.env as Record<string, unknown>
  if (value === undefined) {
    delete env[key]
  } else {
    env[key] = value
  }
}

afterAll(() => {
  const env = import.meta.env as Record<string, unknown>
  for (const key of Object.keys(env)) {
    delete env[key]
  }
  Object.assign(env, originalEnv)
})

describe("resolveMediaUrl", () => {
  beforeEach(() => {
    vi.resetModules()
    setEnv("VITE_BACKEND_ORIGIN", undefined)
    setEnv("DEV", true)
  })

  it("returns empty string for empty input", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl(undefined)).toBe("")
    expect(resolveMediaUrl("   ")).toBe("")
  })

  it("keeps absolute URLs untouched", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    const absolute = "https://cdn.example/images/photo.png"
    expect(resolveMediaUrl(absolute)).toBe(absolute)
  })

  it("prefixes backend origin for media paths", async () => {
    setEnv("VITE_BACKEND_ORIGIN", "https://api.example.com")
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("/media/avatar.png")).toBe("https://api.example.com/media/avatar.png")
    expect(resolveMediaUrl("static/logo.svg")).toBe("https://api.example.com/static/logo.svg")
    expect(resolveMediaUrl("/api/v1/chats/chat-id/attachments/file.pdf")).toBe(
      "https://api.example.com/api/v1/chats/chat-id/attachments/file.pdf"
    )
  })

  it("downgrades to relative path in dev when origin is missing", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("media/avatar.png")).toBe("/media/avatar.png")
  })

  it("falls back to relative path in production when origin is missing", async () => {
    setEnv("DEV", false)
    const { resolveMediaUrl } = await import("@/utils/media")
    // Now falls back to relative path instead of throwing
    expect(resolveMediaUrl("/media/avatar.png")).toBe("/media/avatar.png")
  })

  it("allows overriding origin explicitly", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("/media/avatar.png", "https://override.example")).toBe(
      "https://override.example/media/avatar.png"
    )
  })

  it("keeps unrelated relative paths untouched", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("images/photo.png")).toBe("images/photo.png")
  })
})

describe("addVersionParam", () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it("appends version parameter", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("https://example.com/image.png", 123)).toBe(
      "https://example.com/image.png?_v=123"
    )
  })

  it("updates existing parameter", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("https://example.com/image.png?_v=1", 2)).toBe(
      "https://example.com/image.png?_v=2"
    )
  })

  it("handles relative URLs", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("/media/photo.png", 7)).toBe("/media/photo.png?_v=7")
  })

  it("returns original URL when version is not provided", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("https://example.com/image.png")).toBe("https://example.com/image.png")
    expect(addVersionParam(undefined, 1)).toBe("")
  })

  it("falls back to string concatenation when URL parsing fails", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("http://[invalid", "a b")).toBe("http://[invalid?_v=a%20b")
    expect(addVersionParam("http://[invalid?existing=1", 3)).toBe("http://[invalid?existing=1&_v=3")
  })

  it("keeps absolute URLs absolute even on the internal placeholder host", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("http://internal.placeholder/a.png", 1)).toBe(
      "http://internal.placeholder/a.png?_v=1"
    )
    expect(addVersionParam("HTTPS://internal.placeholder/a.png", 1)).toBe(
      "https://internal.placeholder/a.png?_v=1"
    )
    expect(addVersionParam("//internal.placeholder/a.png", 1)).toBe(
      "http://internal.placeholder/a.png?_v=1"
    )
  })

  it("keeps relative URLs with a doubled slash relative", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("/media//a.png", 1)).toBe("/media//a.png?_v=1")
    expect(addVersionParam("media/a.png", 1)).toBe("/media/a.png?_v=1")
  })

  it("keeps non-http scheme URLs intact without stripping dummy base", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("blob:https://example.com/preview", 3)).toBe(
      "blob:https://example.com/preview?_v=3"
    )
  })

  it("treats null and empty versions as no-op values", async () => {
    const { addVersionParam } = await import("@/utils/media")
    const url = "/media/image.png"
    expect(addVersionParam(url, null)).toBe(url)
    expect(addVersionParam(url, "")).toBe(url)
  })

  it("preserves query parameters and hash fragments on relative URLs", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("/media/photo.png?fit=crop#hero", 7)).toBe(
      "/media/photo.png?fit=crop&_v=7#hero"
    )
  })

  it("does not strip host-prefix spoofed URLs matching the dummy base prefix", async () => {
    const { addVersionParam } = await import("@/utils/media")
    expect(addVersionParam("http://internal.placeholder.evil.com/a.png?x=1#frag", 1)).toBe(
      "http://internal.placeholder.evil.com/a.png?x=1&_v=1#frag"
    )
    expect(addVersionParam("  http://internal.placeholder.evil.com/a.png?x=1#frag", 1)).toBe(
      "http://internal.placeholder.evil.com/a.png?x=1&_v=1#frag"
    )
    expect(addVersionParam("  http://internal.placeholder:8080/a.png", 1)).toBe(
      "http://internal.placeholder:8080/a.png?_v=1"
    )
  })
})

describe("resolveMediaUrl security and proxy helpers", () => {
  it.each([
    { source: "/media/photo.webp", expected: true },
    { source: "media/photo.webp", expected: true },
    { source: "/static/logo.png", expected: true },
    { source: "/api/v1/img/story_covers/demo.webp?w=400", expected: true },
    { source: "  /media/photo.webp  ", expected: true },
    { source: "http://localhost/api/v1/img/story_covers/demo.webp", expected: false },
    { source: "https://images.example.test/photo.webp", expected: false },
    { source: "//images.example.test/photo.webp", expected: false },
    { source: "/assets/logo.png", expected: false },
    { source: "blob:http://localhost/preview", expected: false },
    { source: "", expected: false },
  ])("reports image proxy width support for $source", async ({ source, expected }) => {
    const { supportsImageProxyWidth } = await import("@/utils/media")
    expect(supportsImageProxyWidth(source)).toBe(expected)
  })

  it.each([
    "javascript:alert(1)",
    "java\tscript:alert(1)",
    "java script:alert(1)",
    "java\x7fscript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<p>x</p>",
    "data:image/svg+xml,<svg onload=alert(1)>",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/png;base64,",
    "data:image/png;base64,   ",
    "data:image/png;base64,not_base64!<script>",
    "ftp://evil.com/x",
    "file:///etc/passwd",
    "//evil.com/x",
    "/\\evil.com/x",
    "http://[invalid",
    "https://user@evil.com/x",
    ["https://user", "acct@evil.com/x"].join(":"),
    "\u0001",
  ])("rejects dangerous or invalid URL %s", async (value) => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl(`  ${value}`)).toBe("")
  })

  it("keeps blob previews and valid data:image base64 URLs unchanged", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("blob:https://example.com/preview")).toBe(
      "blob:https://example.com/preview"
    )
    expect(resolveMediaUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA")
  })

  it("passes blob object URLs through without parsing them as web URLs", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("blob://[unclosed/preview")).toBe("blob://[unclosed/preview")
  })

  it("creates an image proxy URL with width and normalized origin", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(resolveProxyImageUrl("media/photo.png", 320, "https://api.example.com///")).toBe(
      "https://api.example.com/api/v1/img/media/photo.png?w=320"
    )
  })

  it("supports an already proxied path and relative nginx mode", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(resolveProxyImageUrl("/api/v1/img/photo.png", undefined, "")).toBe(
      "/api/v1/img/photo.png"
    )
    expect(resolveProxyImageUrl("/media/photo.png", undefined, "")).toBe(
      "/api/v1/img/media/photo.png"
    )
    expect(resolveProxyImageUrl("/media/photo.png", undefined, undefined)).toBe(
      "/api/v1/img/media/photo.png"
    )
  })

  it("delegates non-media paths, absolute URLs, blobs, and empty input", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(resolveProxyImageUrl("avatar.png", undefined, "https://api.example.com")).toBe(
      "avatar.png"
    )
    expect(resolveProxyImageUrl("https://cdn.example.com/photo.png")).toBe(
      "https://cdn.example.com/photo.png"
    )
    expect(resolveProxyImageUrl("blob:https://example.com/preview")).toBe(
      "blob:https://example.com/preview"
    )
    expect(resolveProxyImageUrl(undefined)).toBe("")
    expect(resolveProxyImageUrl("", 320, "https://api.example.com")).toBe("")
    expect(resolveProxyImageUrl("   ", 320, "https://api.example.com")).toBe("")
  })

  it("preserves query parameters and hash fragments on relative proxy URLs", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(resolveProxyImageUrl("/media/photo.png?fit=crop#hero", 320, "")).toBe(
      "/api/v1/img/media/photo.png?fit=crop&w=320#hero"
    )
  })

  it("does not strip origins that only share the dummy base string prefix", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(
      resolveProxyImageUrl("/media/photo.png", 320, "http://internal.placeholder.evil.com")
    ).toBe("http://internal.placeholder.evil.com/api/v1/img/media/photo.png?w=320")
    expect(resolveProxyImageUrl("/media/photo.png", 320, "http://internal.placeholder:8080")).toBe(
      "http://internal.placeholder:8080/api/v1/img/media/photo.png?w=320"
    )
  })
})

describe("sanitizeUrl", () => {
  it("allows safe protocols and relative paths", async () => {
    const { sanitizeUrl } = await import("@/utils/media")
    expect(sanitizeUrl("https://example.com/photo.png")).toBe("https://example.com/photo.png")
    expect(sanitizeUrl("/media/photo.png")).toBe(`${window.location.origin}/media/photo.png`)
    expect(sanitizeUrl("blob:https://example.com/preview")).toBe("blob:https://example.com/preview")
    expect(sanitizeUrl("mailto:user@example.com")).toBe("mailto:user@example.com")
    expect(sanitizeUrl("tel:+79990000000")).toBe("tel:+79990000000")
    expect(sanitizeUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA")
  })

  it.each([
    "",
    "   ",
    "javascript:alert(1)",
    "java\tscript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "data:image/svg+xml,<svg onload=alert(1)>",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/png;base64,",
    "data:image/png;base64,not_base64!<script>",
    "ftp://example.com/file",
    "file:///etc/passwd",
    "http://[invalid",
    "https://user@evil.com/a.png",
    ["https://user", "acct@evil.com/a.png"].join(":"),
    null as unknown as string,
  ])("returns null for unsafe or malformed URL %s", async (value) => {
    const { sanitizeUrl } = await import("@/utils/media")
    expect(sanitizeUrl(value)).toBeNull()
  })

  it("uses the relative-path fallback when executed without window", async () => {
    const { sanitizeUrl } = await import("@/utils/media")
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
    Reflect.deleteProperty(globalThis, "window")
    try {
      expect(sanitizeUrl("/media/photo.png")).toBe("/media/photo.png")
      expect(sanitizeUrl("mailto:user@example.com")).toBe("mailto:user@example.com")
      expect(sanitizeUrl("https://evil.com/http://internal.placeholder")).toBe(
        "https://evil.com/http://internal.placeholder"
      )
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "window", descriptor)
    }
  })

  it("does not strip host-prefix spoofed URLs when executed without window", async () => {
    const { sanitizeUrl } = await import("@/utils/media")
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
    Reflect.deleteProperty(globalThis, "window")
    try {
      expect(sanitizeUrl("/media/photo.png?fit=crop#hero")).toBe("/media/photo.png?fit=crop#hero")
      expect(sanitizeUrl("http://internal.placeholder.evil.com/path?x=1#top")).toBe(
        "http://internal.placeholder.evil.com/path?x=1#top"
      )
      expect(sanitizeUrl("/\\internal.placeholder.evil.com/path?x=1#top")).toBe(
        "http://internal.placeholder.evil.com/path?x=1#top"
      )
      expect(sanitizeUrl("/\\internal.placeholder:8080/path")).toBe(
        "http://internal.placeholder:8080/path"
      )
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "window", descriptor)
    }
  })

  it("percent-encodes HTML metacharacters while preserving ampersands in query strings", async () => {
    const { sanitizeUrl } = await import("@/utils/media")

    const absolute = sanitizeUrl("https://example.com/p?a=1&b='\"<>#f'\"<>")
    expect(absolute).toBe("https://example.com/p?a=1&b=%27%22%3C%3E#f%27%22%3C%3E")
    expect(absolute).not.toMatch(/[<>"']/)
    expect(absolute).toContain("?a=1&b=")

    const blobUrl = sanitizeUrl("blob:https://example.com/preview?a=1&b='\"<>#h'\"<>")
    expect(blobUrl).toBe("blob:https://example.com/preview?a=1&b=%27%22%3C%3E#h%27%22%3C%3E")
    expect(blobUrl).not.toMatch(/[<>"']/)

    const mailtoUrl = sanitizeUrl('mailto:user@example.com?subject=<tag>&body=\'"x"')
    expect(mailtoUrl).toBe("mailto:user@example.com?subject=%3Ctag%3E&body=%27%22x%22")
    expect(mailtoUrl).not.toMatch(/[<>"']/)
  })

  it("percent-encodes HTML metacharacters on relative URLs without window while keeping query ampersands", async () => {
    const { sanitizeUrl } = await import("@/utils/media")
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
    Reflect.deleteProperty(globalThis, "window")
    try {
      const relative = sanitizeUrl("/media/photo.png?fit=crop&q='1'&t=\"2\"#<x>'y'")
      expect(relative).toBe("/media/photo.png?fit=crop&q=%271%27&t=%222%22#%3Cx%3E%27y%27")
      expect(relative).not.toMatch(/[<>"']/)
      expect(relative).toContain("?fit=crop&q=")
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "window", descriptor)
    }
  })
})

describe("media URL edge cases", () => {
  const ORIGIN = "https://api.example.com"

  it("prefixes media paths that merely contain a double slash, colon keyword or blob marker", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("media/albums//cover.png", ORIGIN)).toBe(
      "https://api.example.com/media/albums//cover.png"
    )
    expect(resolveMediaUrl("media/blob:cover.png", ORIGIN)).toBe(
      "https://api.example.com/media/blob:cover.png"
    )
    expect(resolveMediaUrl("media/javascript:cover.png", ORIGIN)).toBe(
      "https://api.example.com/media/javascript:cover.png"
    )
  })

  it("prefixes event attachment paths only when they start with the events route", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("/api/v1/events/42/cover.png", ORIGIN)).toBe(
      "https://api.example.com/api/v1/events/42/cover.png"
    )
  })

  it("trims the origin and removes every trailing slash from it", async () => {
    const { resolveMediaUrl } = await import("@/utils/media")
    expect(resolveMediaUrl("/media/a.png", `  ${ORIGIN}  `)).toBe(
      "https://api.example.com/media/a.png"
    )
    expect(resolveMediaUrl("/media/a.png", `${ORIGIN}///`)).toBe(
      "https://api.example.com/media/a.png"
    )
    expect(resolveMediaUrl("/media/a.png", `${ORIGIN}/`)).toBe(
      "https://api.example.com/media/a.png"
    )
  })

  it("trims the raw path before choosing the image proxy", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(resolveProxyImageUrl("  media/p.png  ", undefined, ORIGIN)).toBe(
      "https://api.example.com/api/v1/img/media/p.png"
    )
  })

  it("trims a padded origin for proxied images", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(resolveProxyImageUrl("/media/p.png", undefined, `${ORIGIN} `)).toBe(
      "https://api.example.com/api/v1/img/media/p.png"
    )
  })

  it("proxies static assets and keeps already proxied paths with a width", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(resolveProxyImageUrl("/static/logo.png", 64, "")).toBe(
      "/api/v1/img/static/logo.png?w=64"
    )
    expect(resolveProxyImageUrl("/api/v1/img/photo.png", 100, "")).toBe(
      "/api/v1/img/photo.png?w=100"
    )
  })

  it("only strips the proxy prefix when the path starts with it", async () => {
    const { resolveProxyImageUrl } = await import("@/utils/media")
    expect(resolveProxyImageUrl("/media/api/v1/img/x.png", undefined, "")).toBe(
      "/api/v1/img/media/api/v1/img/x.png"
    )
  })
})
