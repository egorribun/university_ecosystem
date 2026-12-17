import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { sanitize_rich_text } from "wasm-sanitizer"
import { ensureTrustedTypesPolicies, getAppTrustedTypesPolicy, sanitizeHTML } from "../trustedTypes"

vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  sanitize_rich_text: vi.fn((value: string) => `[clean]${value}`),
}))

type TestWindow = Window & {
  trustedTypes?: unknown
  __ttSanitizePolicy?: unknown
  __ttAppPolicy?: unknown
}

describe("trustedTypes edge cases", () => {
  const originalTrustedTypes = (window as TestWindow).trustedTypes

  beforeEach(() => {
    vi.clearAllMocks()
    const win = window as TestWindow
    delete win.__ttSanitizePolicy
    delete win.__ttAppPolicy
    win.trustedTypes = originalTrustedTypes
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    const win = window as TestWindow
    delete win.__ttSanitizePolicy
    delete win.__ttAppPolicy
    win.trustedTypes = originalTrustedTypes
  })

  it("does not poison the sanitize policy cache when trustedTypes is absent on first call", async () => {
    const win = window as TestWindow
    win.trustedTypes = undefined
    expect(await sanitizeHTML("<b>first</b>")).toBe("[clean]<b>first</b>")

    const createHTML = vi.fn((value: string) => `[policy]${value}`)
    win.trustedTypes = {
      createPolicy: vi.fn(() => ({
        createHTML,
        createScriptURL: (v: string) => v,
      })),
    }

    expect(await sanitizeHTML("<b>second</b>")).toBe("[policy]<b>second</b>")
    expect(createHTML).toHaveBeenCalledWith("<b>second</b>")
  })

  it("caches a created sanitize policy across calls and initializes app policy even when sanitize failed", async () => {
    const win = window as TestWindow
    const createHTML = vi.fn((value: string) => `[policy]${value}`)
    const createPolicy = vi.fn(() => ({
      createHTML,
      createScriptURL: (v: string) => v,
    }))
    win.trustedTypes = { createPolicy }

    // First call creates and caches __ttSanitizePolicy; second call must still use the policy.
    expect(await sanitizeHTML("<p>one</p>")).toBe("[policy]<p>one</p>")
    expect(await sanitizeHTML("<p>two</p>")).toBe("[policy]<p>two</p>")
    expect(createHTML).toHaveBeenCalledTimes(2)
    expect(createPolicy).toHaveBeenCalledTimes(1)

    // With cached sanitizer failure (__ttSanitizePolicy === false), ensureTrustedTypesPolicies
    // must still initialize __ttAppPolicy without clearing the sanitizer failure marker.
    delete win.__ttAppPolicy
    win.__ttSanitizePolicy = false
    createPolicy.mockClear()
    createHTML.mockClear()

    await ensureTrustedTypesPolicies()
    expect(createPolicy).toHaveBeenCalledTimes(1)
    expect(getAppTrustedTypesPolicy()).not.toBeNull()
    expect(await sanitizeHTML("<p>three</p>")).toBe("[clean]<p>three</p>")
    expect(createHTML).not.toHaveBeenCalled()
  })

  it("falls back to escaped plain text in SSR when sanitize_rich_text throws", async () => {
    vi.stubGlobal("window", undefined)
    vi.mocked(sanitize_rich_text).mockImplementationOnce(() => {
      throw new Error("wasm unavailable")
    })

    await expect(sanitizeHTML("<p>Alert & \"quote\" 'x'</p>")).resolves.toBe(
      "Alert &amp; &quot;quote&quot; &#39;x&#39;"
    )
  })
})
