import { describe, it, expect, vi, beforeEach } from "vitest"

// This file mocks the wasm-sanitizer package per-file (vi.mock is hoisted) so we
// can drive the fallback branches that the WASM-initialized happy path in
// setupTests.ts never reaches.
vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  strip_html: vi.fn((s: string) => s),
}))

vi.mock("@/app/logger", () => ({
  logWarning: vi.fn((..._args: unknown[]) => undefined),
}))

// ensureWasmSanitizerInitialized memoizes a successful initialization for the
// life of its module, so every test loads fresh copies of the sanitizer and of
// the mocked packages it drives. Which test runs first then cannot decide
// whether a rejected initialization is observed.
let initializeWasmSanitizer: (typeof import("wasm-sanitizer"))["default"]
let strip_html: (typeof import("wasm-sanitizer"))["strip_html"]
let sanitizeNewsText: (typeof import("../sanitize"))["sanitizeNewsText"]

beforeEach(async () => {
  vi.resetModules()
  ;({ default: initializeWasmSanitizer, strip_html } = await import("wasm-sanitizer"))
  ;({ sanitizeNewsText } = await import("../sanitize"))
  vi.clearAllMocks()
})

it("returns a text-only fallback when browser WASM initialization fails", async () => {
  vi.mocked(initializeWasmSanitizer).mockRejectedValueOnce(
    new Error("CSP blocked WASM compilation")
  )
  await expect(sanitizeNewsText("List<String> and x <y <p>safe summary</p>")).resolves.toBe(
    "List<String> and x <y safe summary"
  )
  expect(strip_html).not.toHaveBeenCalled()
})

it("keeps decoded text plain when strip_html throws", async () => {
  vi.mocked(strip_html).mockImplementationOnce(() => {
    throw new Error("wasm error")
  })
  await expect(sanitizeNewsText("&lt;b&gt;plain&lt;/b&gt;")).resolves.toBe("<b>plain</b>")
})

describe("sanitizeNewsText — regex fallback", () => {
  it("falls back to stripping tags when strip_html throws", async () => {
    vi.mocked(strip_html).mockImplementation(() => {
      throw new Error("wasm unavailable")
    })
    const result = await sanitizeNewsText("<span>plain</span> <i>text</i>")
    expect(result).toBe("plain text")
  })

  it("uses strip_html directly when it does not throw", async () => {
    vi.mocked(strip_html).mockImplementation((s: string) => `[stripped]${s}`)
    const result = await sanitizeNewsText("<p>y</p>")
    expect(result).toBe("[stripped]<p>y</p>")
    expect(strip_html).toHaveBeenCalledWith("<p>y</p>")
  })

  it("coerces null/undefined to empty string", async () => {
    vi.mocked(strip_html).mockImplementation((s: string) => s)
    expect(await sanitizeNewsText(null)).toBe("")
    expect(await sanitizeNewsText(undefined)).toBe("")
  })
})
