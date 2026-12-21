import { afterEach, describe, expect, it } from "vitest"

import { resolveMediaUrl, sanitizeUrl } from "../media"

describe("media edge cases", () => {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")

  afterEach(() => {
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor)
    }
  })

  it("rejects data:image URLs whose base64 payload begins with invalid characters", () => {
    expect(resolveMediaUrl("data:image/png;base64,<script>AAAA")).toBe("")
    expect(sanitizeUrl("data:image/png;base64,<script>AAAA")).toBeNull()
    expect(resolveMediaUrl("data:image/png;base64,!AAAA=")).toBe("")
    expect(resolveMediaUrl("data:image/png;base64,AAAA===")).toBe("")
    expect(sanitizeUrl("data:image/png;base64,AAAA===")).toBeNull()
  })

  it("rejects http(s) URLs with password-only credentials in resolveMediaUrl and sanitizeUrl", () => {
    const credentialUrl = "https://:example-cred@example.com/a.png"
    expect(resolveMediaUrl(credentialUrl)).toBe("")
    expect(sanitizeUrl(credentialUrl)).toBeNull()
  })

  it("percent-encodes angle brackets and double quotes inside opaque-path URLs", () => {
    expect(sanitizeUrl('mailto:"<user>"@example.com')).toBe("mailto:%22%3Cuser%3E%22@example.com")
    expect(sanitizeUrl('blob:https://example.com/a<b>"c"')).toBe(
      "blob:https://example.com/a%3Cb%3E%22c%22"
    )
  })

  it("strips the 0x1f control character boundary before validating schemes and payloads", () => {
    expect(resolveMediaUrl("java\u001fscript:alert(1)")).toBe("")
    expect(resolveMediaUrl("\u001f")).toBe("")
    expect(resolveMediaUrl("data:image/png;base64,AA\u001fAA")).toBe(
      "data:image/png;base64,AA\u001fAA"
    )
  })

  it("trims surrounding whitespace on valid relative and absolute media URLs", () => {
    expect(resolveMediaUrl("  /media/avatar.png  ", "https://api.example.com")).toBe(
      "https://api.example.com/media/avatar.png"
    )
    expect(resolveMediaUrl("  https://cdn.example/photo.png  ")).toBe(
      "https://cdn.example/photo.png"
    )
  })

  it("keeps backslash-authority URLs targeting the placeholder host absolute when window is present", () => {
    expect(sanitizeUrl("/\\internal.placeholder/path")).toBe("http://internal.placeholder/path")
  })

  it("keeps explicit placeholder-origin URLs absolute when window is absent", () => {
    Reflect.deleteProperty(globalThis, "window")

    expect(sanitizeUrl("http://internal.placeholder/a.png")).toBe(
      "http://internal.placeholder/a.png"
    )
    expect(sanitizeUrl("//internal.placeholder/a.png")).toBe("http://internal.placeholder/a.png")
  })
})
