/** @vitest-environment node */

import { describe, expect, it, vi } from "vitest"

vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  strip_html: vi.fn((source: string) => source),
}))

vi.mock("@/app/logger", () => ({ logWarning: vi.fn() }))

import { sanitizeHttpUrl } from "../sanitize"

describe("URL helpers on the server", () => {
  it("accepts absolute http(s) URLs without a window", () => {
    expect(sanitizeHttpUrl("https://news.test/a?b=1")).toBe("https://news.test/a?b=1")
  })

  it("rejects relative URLs without a window to resolve them against", () => {
    expect(sanitizeHttpUrl("/news/1")).toBeNull()
  })
})
