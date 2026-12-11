import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  createTrustedScriptURL,
  ensureTrustedTypesPolicies,
  getAppTrustedTypesPolicy,
  sanitizeHTML,
} from "../trustedTypes"
import { sanitize_rich_text } from "wasm-sanitizer"

vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  sanitize_rich_text: vi.fn((s: string) => s + " (sanitized)"),
}))

describe("trustedTypes util", () => {
  const originalTrustedTypes = (window as unknown as { trustedTypes: unknown }).trustedTypes

  beforeEach(() => {
    vi.clearAllMocks()
    // Clear cached policies from window
    delete (window as unknown as { __ttSanitizePolicy?: unknown }).__ttSanitizePolicy
    delete (window as unknown as { __ttAppPolicy?: unknown }).__ttAppPolicy
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = originalTrustedTypes
  })

  afterEach(() => {
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = originalTrustedTypes
    vi.unstubAllEnvs()
  })

  it("sanitizes HTML directly when TrustedTypes is not supported", async () => {
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = undefined
    const input = "<b>hello</b>"
    const result = await sanitizeHTML(input)
    expect(result).toBe("<b>hello</b> (sanitized)")
    expect(sanitize_rich_text).toHaveBeenCalledWith(input)
  })

  it("uses TrustedTypes policy when supported", async () => {
    const createHTML = vi.fn((s: string) => s + " (policy sanitized)")
    const mockPolicy = {
      createHTML,
    }
    const mockFactory = {
      createPolicy: vi.fn((name: string, _rules: Record<string, (value: string) => string>) => {
        if (name === "app") return mockPolicy
        return {}
      }),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = mockFactory

    const result = await sanitizeHTML("<b>test</b>")
    expect(result).toBe("<b>test</b> (policy sanitized)")
    expect(mockFactory.createPolicy).toHaveBeenCalledWith("app", expect.anything())
    expect(createHTML).toHaveBeenCalledWith("<b>test</b>")
    const sanitizerRules = mockFactory.createPolicy.mock.calls[0]?.[1] as {
      createHTML: (value: string) => string
    }
    expect(sanitizerRules.createHTML("<i>rule</i>")).toBe("<i>rule</i> (sanitized)")
  })

  it("reuses the allowed app policy for sanitization and script URLs", async () => {
    const policyRules = new Map<string, Record<string, (value: string) => string>>()
    const mockFactory = {
      createPolicy: vi.fn((name: string, rules: Record<string, (value: string) => string>) => {
        policyRules.set(name, rules)
        return rules
      }),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = mockFactory

    await ensureTrustedTypesPolicies()
    await ensureTrustedTypesPolicies()
    const sanitized = await sanitizeHTML("<b>sanitized</b>")
    const scriptUrl = createTrustedScriptURL("/safe.js")

    expect(mockFactory.createPolicy).toHaveBeenCalledTimes(1)
    expect(mockFactory.createPolicy).toHaveBeenCalledWith("app", expect.anything())
    expect(policyRules.get("app")?.createHTML?.("<i>app</i>")).toBe("<i>app</i> (sanitized)")
    expect(policyRules.get("app")?.createScriptURL?.("/safe.js")).toContain("/safe.js")
    expect(sanitized).toBe("<b>sanitized</b> (sanitized)")
    expect(scriptUrl).toContain("/safe.js")
  })

  it("enforces allowed script origins in app policy", () => {
    let policyCallback: (val: string) => string
    const mockFactory = {
      createPolicy: vi.fn((name, options) => {
        if (name === "app") {
          policyCallback = options.createScriptURL
          return {
            createScriptURL: (val: string) => policyCallback(val),
          }
        }
        return {}
      }),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = mockFactory

    // This creates the policy and captures the callback
    createTrustedScriptURL("/foo.js")

    expect(mockFactory.createPolicy).toHaveBeenCalledWith("app", expect.anything())

    // Should allow same origin (relative URL)
    expect(() => policyCallback("/valid.js")).not.toThrow()

    // Should allow same origin (absolute URL)
    expect(() => policyCallback(window.location.origin + "/valid.js")).not.toThrow()

    // Should block unknown external origin
    expect(() => policyCallback("https://evil.com/malice.js")).toThrow(TypeError)
  })

  it("ignores a malformed document location while building the allowlist", async () => {
    const originalWindow = globalThis.window
    const mockFactory = {
      createPolicy: vi.fn(
        (_name: string, rules: Record<string, (value: string) => string>) => rules
      ),
    }
    vi.stubGlobal("window", {
      trustedTypes: mockFactory,
      location: { href: "not a URL" },
    })

    try {
      await ensureTrustedTypesPolicies()
      expect(mockFactory.createPolicy).toHaveBeenCalledWith("app", expect.anything())
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("uses direct sanitizer and raw URL fallbacks during SSR", async () => {
    const originalWindow = globalThis.window
    vi.stubGlobal("window", undefined)

    try {
      await expect(ensureTrustedTypesPolicies()).resolves.toBeUndefined()
      await expect(sanitizeHTML("<b>server</b>")).resolves.toBe("<b>server</b> (sanitized)")
      expect(createTrustedScriptURL("/server.js")).toBe("/server.js")
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("keeps server sanitization text-only and HTML-escaped if the WASM binding is cold", async () => {
    const originalWindow = globalThis.window
    vi.stubGlobal("window", undefined)
    vi.mocked(sanitize_rich_text).mockImplementation(() => {
      throw new Error("WASM not initialized")
    })

    try {
      await expect(sanitizeHTML("<p>safe &amp; sound</p>")).resolves.toBe("safe &amp; sound")
      await expect(sanitizeHTML("&lt;img src=x onerror=alert(1)&gt;")).resolves.toBe(
        "&lt;img src=x onerror=alert(1)&gt;"
      )
      await expect(
        sanitizeHTML("<textarea>&lt;script&gt;alert(1)&lt;/script&gt;</textarea>")
      ).resolves.toBe("&lt;script&gt;alert(1)&lt;/script&gt;")
      await expect(sanitizeHTML(`<p>&quot;quoted&quot; &amp; &#39;single&#39;</p>`)).resolves.toBe(
        "&quot;quoted&quot; &amp; &#39;single&#39;"
      )
    } finally {
      vi.mocked(sanitize_rich_text).mockImplementation((s: string) => s + " (sanitized)")
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("returns HTML-escaped plain text when browser WASM initialization fails", async () => {
    const originalTrustedTypes = (window as unknown as { trustedTypes: unknown }).trustedTypes
    const initialize = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(new Error("WASM compilation blocked"))
    const sanitize = vi.fn((value: string) => `${value} (sanitized)`)
    const createPolicy = vi.fn()
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = { createPolicy }

    vi.resetModules()
    vi.doMock("wasm-sanitizer", () => ({
      default: initialize,
      sanitize_rich_text: sanitize,
    }))

    try {
      const { sanitizeHTML: sanitizeAfterInitializationFailure } = await import("../trustedTypes")
      const result = await sanitizeAfterInitializationFailure(
        "<p>safe <strong>formatted</strong></p>"
      )

      expect(result).toBe("safe formatted")
      expect(result).not.toContain("<")
      expect(initialize).toHaveBeenCalledOnce()
      expect(sanitize).not.toHaveBeenCalled()
      expect(createPolicy).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock("wasm-sanitizer")
      vi.resetModules()
      ;(window as unknown as { trustedTypes: unknown }).trustedTypes = originalTrustedTypes
    }
  })

  it("HTML-escapes entity-encoded payloads when browser WASM initialization fails without Trusted Types", async () => {
    const originalTrustedTypes = (window as unknown as { trustedTypes: unknown }).trustedTypes
    const initialize = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(new Error("WASM compilation blocked"))
    const sanitize = vi.fn((value: string) => `${value} (sanitized)`)
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = undefined

    vi.resetModules()
    vi.doMock("wasm-sanitizer", () => ({
      default: initialize,
      sanitize_rich_text: sanitize,
    }))

    try {
      const { sanitizeHTML: sanitizeAfterInitializationFailure } = await import("../trustedTypes")

      const encodedImg = await sanitizeAfterInitializationFailure(
        "&lt;img src=x onerror=alert(1)&gt;"
      )
      expect(encodedImg).toBe("&lt;img src=x onerror=alert(1)&gt;")
      expect(encodedImg).not.toContain("<")

      const encodedTextarea = await sanitizeAfterInitializationFailure(
        "<textarea>&lt;script&gt;alert(1)&lt;/script&gt;</textarea>"
      )
      expect(encodedTextarea).toBe("&lt;script&gt;alert(1)&lt;/script&gt;")
      expect(encodedTextarea).not.toContain("<")

      expect(
        await sanitizeAfterInitializationFailure(`<p>&quot;a&quot; &amp; &#39;b&#39;</p>`)
      ).toBe("&quot;a&quot; &amp; &#39;b&#39;")
      expect(sanitize).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock("wasm-sanitizer")
      vi.resetModules()
      ;(window as unknown as { trustedTypes: unknown }).trustedTypes = originalTrustedTypes
    }
  })

  it("returns no app policy during SSR", () => {
    const originalWindow = globalThis.window
    vi.stubGlobal("window", undefined)

    try {
      expect(getAppTrustedTypesPolicy()).toBeNull()
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("returns raw script URLs when Trusted Types is unavailable", async () => {
    const originalWindow = globalThis.window
    vi.stubGlobal("window", {
      trustedTypes: undefined,
      location: { href: "https://frontend.example/" },
    })

    try {
      await expect(ensureTrustedTypesPolicies()).resolves.toBeUndefined()
      expect(createTrustedScriptURL("/fallback.js")).toBe("/fallback.js")
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
  })

  it("falls back to WASM when the allowed app policy cannot be created", async () => {
    const mockFactory = {
      createPolicy: vi.fn((name: string) => {
        expect(name).toBe("app")
        throw new Error("Creation forbidden by CSP or browser extension")
      }),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = mockFactory

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await sanitizeHTML("hello")

    // Result should be from WASM sanitizer directly
    expect(result).toBe("hello (sanitized)")
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to create app policy"),
      expect.anything()
    )

    expect(mockFactory.createPolicy).toHaveBeenCalledTimes(1)

    consoleSpy.mockRestore()
  })

  it("propagates sanitizer errors from the allowed policy", async () => {
    const policyError = new TypeError("sanitizer rejected markup")
    const mockFactory = {
      createPolicy: vi.fn((name: string, rules: Record<string, (value: string) => string>) => {
        expect(name).toBe("app")
        return {
          ...rules,
          createHTML: vi.fn(() => {
            throw policyError
          }),
        }
      }),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = mockFactory

    await expect(sanitizeHTML("<img src=x onerror=alert(1)>")).rejects.toBe(policyError)
    expect(mockFactory.createPolicy).toHaveBeenCalledTimes(1)
  })

  it("records app policy creation failure and degrades script URLs to raw values", async () => {
    const mockFactory = {
      createPolicy: vi.fn((name: string) => {
        if (name === "app") {
          throw new Error("App policy forbidden by CSP")
        }
        return { createHTML: vi.fn() }
      }),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = mockFactory
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    await ensureTrustedTypesPolicies()

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to create app policy"),
      expect.anything()
    )
    expect(createTrustedScriptURL("/safe.js")).toBe("/safe.js")
    consoleSpy.mockRestore()
  })

  it("honors cached policy failure sentinels without recreating policies", async () => {
    const win = window as unknown as {
      __ttSanitizePolicy?: unknown
      __ttAppPolicy?: unknown
      trustedTypes?: unknown
    }
    const createPolicy = vi.fn()
    win.trustedTypes = { createPolicy }
    win.__ttSanitizePolicy = false
    win.__ttAppPolicy = false

    await expect(sanitizeHTML("<b>fallback</b>")).resolves.toBe("<b>fallback</b> (sanitized)")
    expect(createTrustedScriptURL("/fallback.js")).toBe("/fallback.js")
    expect(createPolicy).not.toHaveBeenCalled()
  })

  it("allows the configured backend origin for trusted script URLs", async () => {
    vi.resetModules()
    vi.stubEnv("VITE_BACKEND_ORIGIN", "https://backend.example")
    const { createTrustedScriptURL: createScriptURL } = await import("../trustedTypes")
    const factory = {
      createPolicy: vi.fn(
        (_name: string, rules: Record<string, (value: string) => string>) => rules
      ),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = factory

    expect(createScriptURL("https://backend.example/assets/runtime.js")).toBe(
      "https://backend.example/assets/runtime.js"
    )
    expect(createScriptURL(`${window.location.origin}/assets/app.js`)).toBe(
      `${window.location.origin}/assets/app.js`
    )
  })

  it("uses the page origin when no backend origin is configured", async () => {
    vi.resetModules()
    vi.stubEnv("VITE_BACKEND_ORIGIN", undefined)
    const { createTrustedScriptURL: createScriptURL } = await import("../trustedTypes")
    const factory = {
      createPolicy: vi.fn(
        (_name: string, rules: Record<string, (value: string) => string>) => rules
      ),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = factory

    const sameOriginScript = `${window.location.origin}/assets/app.js`
    expect(createScriptURL("/assets/app.js")).toBe(sameOriginScript)
    expect(createScriptURL(sameOriginScript)).toBe(sameOriginScript)
    expect(() => createScriptURL("https://evil.example/malice.js")).toThrow("Blocked script origin")
  })

  it("ignores a malformed backend origin instead of widening the allowlist", async () => {
    vi.resetModules()
    vi.stubEnv("VITE_BACKEND_ORIGIN", "http://[")
    const { createTrustedScriptURL: createScriptURL } = await import("../trustedTypes")
    const factory = {
      createPolicy: vi.fn(
        (_name: string, rules: Record<string, (value: string) => string>) => rules
      ),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = factory

    expect(() => createScriptURL("https://evil.example/malice.js")).toThrow("Blocked script origin")
    expect(createScriptURL("/assets/app.js")).toBe(`${window.location.origin}/assets/app.js`)
  })

  it("propagates createScriptURL errors to caller", () => {
    const mockPolicy = {
      createScriptURL: vi.fn(() => {
        throw new TypeError("Blocked origin")
      }),
    }
    const mockFactory = {
      createPolicy: vi.fn(() => mockPolicy),
    }
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = mockFactory

    expect(() => createTrustedScriptURL("https://evil.com")).toThrow("Blocked origin")
  })
})
