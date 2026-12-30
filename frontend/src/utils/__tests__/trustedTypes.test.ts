import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  createTrustedScriptURL,
  ensureTrustedTypesPolicies,
  getAppTrustedTypesPolicy,
} from "../trustedTypes"

vi.mock("wasm-sanitizer", () => ({
  default: vi.fn(async () => undefined),
  sanitize_rich_text: vi.fn((s: string) => s + " (sanitized)"),
}))

describe("trustedTypes util", () => {
  const originalTrustedTypes = (window as unknown as { trustedTypes: unknown }).trustedTypes

  beforeEach(() => {
    vi.clearAllMocks()
    // Clear cached policies from window
    delete (window as unknown as { __ttAppPolicy?: unknown }).__ttAppPolicy
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = originalTrustedTypes
  })

  afterEach(() => {
    ;(window as unknown as { trustedTypes: unknown }).trustedTypes = originalTrustedTypes
    vi.unstubAllEnvs()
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
    const policy = getAppTrustedTypesPolicy()
    const scriptUrl = createTrustedScriptURL("/safe.js")

    expect(mockFactory.createPolicy).toHaveBeenCalledTimes(1)
    expect(mockFactory.createPolicy).toHaveBeenCalledWith("app", expect.anything())
    expect(policy).toBe(policyRules.get("app"))
    expect(policyRules.get("app")?.createHTML?.("<i>app</i>")).toBe("<i>app</i> (sanitized)")
    expect(policyRules.get("app")?.createScriptURL?.("/safe.js")).toContain("/safe.js")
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

  it("omits policy creation and returns raw URLs during SSR", async () => {
    const originalWindow = globalThis.window
    vi.stubGlobal("window", undefined)

    try {
      await expect(ensureTrustedTypesPolicies()).resolves.toBeUndefined()
      expect(createTrustedScriptURL("/server.js")).toBe("/server.js")
    } finally {
      vi.stubGlobal("window", originalWindow)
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

  it("returns raw script URLs when Trusted Types is unavailable without poisoning policy cache", async () => {
    const originalWindow = globalThis.window
    const stubWindow: {
      trustedTypes?: unknown
      location: { href: string }
    } = {
      trustedTypes: undefined,
      location: { href: "https://frontend.example/" },
    }
    vi.stubGlobal("window", stubWindow)

    try {
      await expect(ensureTrustedTypesPolicies()).resolves.toBeUndefined()
      expect(createTrustedScriptURL("/fallback.js")).toBe("/fallback.js")

      const mockPolicy = { createScriptURL: (value: string) => value, createHTML: (v: string) => v }
      const createPolicy = vi.fn(() => mockPolicy)
      stubWindow.trustedTypes = { createPolicy }

      expect(getAppTrustedTypesPolicy()).toBe(mockPolicy)
      expect(createPolicy).toHaveBeenCalledWith("app", expect.anything())
    } finally {
      vi.stubGlobal("window", originalWindow)
    }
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
    expect(getAppTrustedTypesPolicy()).toBeNull()
    expect(createTrustedScriptURL("/safe.js")).toBe("/safe.js")
    consoleSpy.mockRestore()
  })

  it("honors cached policy failure sentinels without recreating policies", () => {
    const win = window as unknown as {
      __ttAppPolicy?: unknown
      trustedTypes?: unknown
    }
    const createPolicy = vi.fn()
    win.trustedTypes = { createPolicy }
    win.__ttAppPolicy = false

    expect(getAppTrustedTypesPolicy()).toBeNull()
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
