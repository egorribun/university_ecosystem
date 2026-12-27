import { describe, expect, it } from "vitest"
import { escapeHtml } from "@/utils/escapeHtml"

describe("escapeHtml", () => {
  it("escapes all five HTML special characters individually", () => {
    expect(escapeHtml("&")).toBe("&amp;")
    expect(escapeHtml("<")).toBe("&lt;")
    expect(escapeHtml(">")).toBe("&gt;")
    expect(escapeHtml('"')).toBe("&quot;")
    expect(escapeHtml("'")).toBe("&#39;")
  })

  it("escapes all five entities together in markup", () => {
    expect(escapeHtml(`<a href="x" title='y'>a & b</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;a &amp; b&lt;/a&gt;"
    )
  })

  it("returns an empty string unchanged", () => {
    expect(escapeHtml("")).toBe("")
  })

  it("leaves plain text unchanged", () => {
    expect(escapeHtml("Hello world 123")).toBe("Hello world 123")
  })

  it("double-escapes already escaped entities", () => {
    expect(escapeHtml("&amp;")).toBe("&amp;amp;")
  })
})
