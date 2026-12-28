import { describe, expect, it } from "vitest"
import { sanitizeHttpUrl } from "../sanitize"

describe("sanitizeHttpUrl", () => {
  it("resolves same-origin relative URLs against the page origin", () => {
    expect(sanitizeHttpUrl("/news/1?x=2")).toBe(`${window.location.origin}/news/1?x=2`)
  })

  it("normalizes the scheme and host of absolute URLs", () => {
    expect(sanitizeHttpUrl("HTTPS://News.TEST/Path")).toBe("https://news.test/Path")
    expect(sanitizeHttpUrl("http://news.test")).toBe("http://news.test/")
  })

  it.each([
    ["a username", "https://user@news.test/"],
    ["a password", "https://:secret@news.test/"], // pragma: allowlist secret
    ["both credentials", "https://user:secret@news.test/"], // pragma: allowlist secret
  ])("rejects URLs with %s", (_label, url) => {
    expect(sanitizeHttpUrl(url)).toBeNull()
  })

  it.each([
    "javascript:alert(1)",
    "ftp://files.test/a",
    "mailto:a@b.test",
    "http://",
    "",
    "   ",
    null,
    undefined,
  ])("rejects %j", (url) => {
    expect(sanitizeHttpUrl(url)).toBeNull()
  })

  it("rejects a value that only reads as an address when turned into a string", () => {
    expect(sanitizeHttpUrl(["https://news.test/"] as unknown as string)).toBeNull()
  })
})
