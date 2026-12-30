import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  strip_html: vi.fn((s: string) => {
    let output = ""
    let insideTag = false

    for (const char of s) {
      if (char === "<") {
        insideTag = true
        continue
      }
      if (char === ">") {
        insideTag = false
        continue
      }
      if (!insideTag) output += char
    }

    return output
  }),
  logWarning: vi.fn(),
}))

vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  strip_html: mocks.strip_html,
}))

vi.mock("@/app/logger", () => ({
  logWarning: mocks.logWarning,
}))

import { sanitizeNewsText, sanitizeHttpUrl } from "@/utils/sanitize"

beforeEach(() => {
  mocks.strip_html.mockReset()
  mocks.logWarning.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("sanitize utilities", () => {
  describe("sanitizeNewsText", () => {
    it("strips HTML tags via strip_html", async () => {
      mocks.strip_html.mockReturnValue("plain text")
      const result = await sanitizeNewsText("<p>plain text</p>")
      expect(result).toBe("plain text")
    })

    it("returns empty string for null input", async () => {
      await sanitizeNewsText(null)
      expect(mocks.strip_html).toHaveBeenCalledWith("")
    })

    it("falls back to regex strip when wasm-sanitizer throws", async () => {
      mocks.strip_html.mockImplementation(() => {
        throw new Error("WASM unavailable")
      })

      const result = await sanitizeNewsText("<div>content</div>")
      expect(result).toBe("content")
    })

    it("escapes non-tag angles before calling strip_html while keeping HTML tags", async () => {
      mocks.strip_html.mockReturnValue("List&lt;String> and x &lt;y ok")
      const result = await sanitizeNewsText("List<String> and x <y <p>ok</p>")
      expect(mocks.strip_html).toHaveBeenCalledWith("List&lt;String> and x &lt;y <p>ok</p>")
      expect(result).toBe("List&lt;String> and x &lt;y ok")
    })

    it("preserves non-tag angles in the fallback when strip_html throws", async () => {
      mocks.strip_html.mockImplementation(() => {
        throw new Error("WASM unavailable")
      })

      const result = await sanitizeNewsText("List<String> and x <y <div>ok</div>")
      expect(result).toBe("List<String> and x <y ok")
    })

    it("escapes word-adjacent bare tags before calling strip_html while keeping real tags", async () => {
      mocks.strip_html.mockReturnValue("List&lt;A> and List&lt;B> bold")
      const result = await sanitizeNewsText("List<A> and List<B> <b>bold</b>")
      expect(mocks.strip_html).toHaveBeenCalledWith("List&lt;A> and List&lt;B> <b>bold</b>")
      expect(result).toBe("List&lt;A> and List&lt;B> bold")

      mocks.strip_html.mockClear()
      mocks.strip_html.mockReturnValue("List&lt;A> ")
      await sanitizeNewsText("List<A> <script>alert(1)</script>")
      expect(mocks.strip_html).toHaveBeenCalledWith("List&lt;A> <script>alert(1)</script>")
    })

    it("preserves word-adjacent bare tags in the fallback while stripping bold and script tags", async () => {
      mocks.strip_html.mockImplementation(() => {
        throw new Error("WASM unavailable")
      })

      expect(await sanitizeNewsText("List<A> and List<B> <b>bold</b>")).toBe(
        "List<A> and List<B> bold"
      )
      const withScript = await sanitizeNewsText(
        "List<A> and List<B> <b>bold</b> <script>alert(1)</script>"
      )
      expect(withScript).toContain("List<A> and List<B>")
      expect(withScript).toContain("bold")
      expect(withScript).not.toContain("<b>")
      expect(withScript).not.toContain("</b>")
      expect(withScript).not.toContain("<script>")
      expect(withScript).not.toContain("</script>")
    })
  })

  describe("sanitizeHttpUrl", () => {
    it("returns null for null input", () => {
      expect(sanitizeHttpUrl(null)).toBeNull()
    })

    it("returns null for undefined input", () => {
      expect(sanitizeHttpUrl(undefined)).toBeNull()
    })

    it("returns null for empty string", () => {
      expect(sanitizeHttpUrl("")).toBeNull()
    })

    it("allows valid http URL", () => {
      const result = sanitizeHttpUrl("http://example.com/page")
      expect(result).toBe("http://example.com/page")
    })

    it("allows valid https URL", () => {
      const result = sanitizeHttpUrl("https://example.com/page")
      expect(result).toBe("https://example.com/page")
    })

    it("rejects javascript: protocol", () => {
      expect(sanitizeHttpUrl("javascript:alert(1)")).toBeNull()
    })

    it("rejects data: protocol", () => {
      expect(sanitizeHttpUrl("data:text/html,<h1>hello</h1>")).toBeNull()
    })

    it("rejects ftp: protocol", () => {
      expect(sanitizeHttpUrl("ftp://files.example.com/file")).toBeNull()
    })

    it("rejects URLs with username/password", () => {
      expect(sanitizeHttpUrl("https://admin:pass@evil.com")).toBeNull() // pragma: allowlist secret
    })

    it("handles relative URLs by resolving against window.location.origin", () => {
      const result = sanitizeHttpUrl("/path/to/page")
      expect(result).toMatch(/^https?:\/\//)
      expect(result).toContain("/path/to/page")
    })

    it("uses the safe fallback base when the browser location is unavailable", () => {
      vi.stubGlobal("window", undefined)

      expect(sanitizeHttpUrl("/path/to/page")).toBeNull()
    })

    it("rejects malformed URLs without throwing", () => {
      expect(sanitizeHttpUrl("http://[invalid-host")).toBeNull()
    })
  })
})
