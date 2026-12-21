// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { sanitize_rich_text } from "wasm-sanitizer"
import { sanitizeHTML } from "../trustedTypes"

vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  sanitize_rich_text: vi.fn((value: string) => `[clean]${value}`),
}))

describe("trustedTypes SSR fallback without window global", () => {
  it("returns escaped plain text when sanitize_rich_text throws in a node environment without window", async () => {
    vi.mocked(sanitize_rich_text).mockImplementationOnce(() => {
      throw new Error("wasm unavailable")
    })

    await expect(sanitizeHTML("<p>Alert & \"quote\" 'x'</p>")).resolves.toBe(
      "Alert &amp; &quot;quote&quot; &#39;x&#39;"
    )
  })
})
