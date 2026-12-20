/** @vitest-environment node */

import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  ensureWasmSanitizerInitialized: vi.fn(async () => false),
  strip_html: vi.fn((source: string) => `[wasm-stripped]${source}`),
  sanitize_rich_text: vi.fn((source: string) => `[wasm-rich]${source}`),
}))

vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  sanitize_rich_text: mocks.sanitize_rich_text,
  strip_html: mocks.strip_html,
}))

vi.mock("@/utils/wasmSanitizer", () => ({
  ensureWasmSanitizerInitialized: mocks.ensureWasmSanitizerInitialized,
}))

vi.mock("@/app/logger", () => ({ logWarning: vi.fn() }))

import { sanitizeNewsText } from "../sanitize"

describe("sanitizeNewsText in SSR", () => {
  it("calls strip_html directly without browser WASM initialization when window is absent", async () => {
    expect(typeof window).toBe("undefined")
    mocks.ensureWasmSanitizerInitialized.mockClear()

    await expect(sanitizeNewsText("<p>Hello</p>")).resolves.toBe("[wasm-stripped]<p>Hello</p>")
    expect(mocks.ensureWasmSanitizerInitialized).not.toHaveBeenCalled()
  })
})
