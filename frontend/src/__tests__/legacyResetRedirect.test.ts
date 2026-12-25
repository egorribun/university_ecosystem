import { describe, expect, it } from "vitest"
import {
  createLegacyResetRedirectResponse,
  resolveLegacyResetRedirectLocation,
} from "../legacyResetRedirect"

describe("legacyResetRedirect", () => {
  it("redirects legacy query-string reset links to the legacy fragment and drops extra params", () => {
    const location = resolveLegacyResetRedirectLocation(
      new URL("https://app.example/reset-password?token=abc-123&lang=ru&next=https://evil.example")
    )

    expect(location).toBe("/reset-password#legacy-token=abc-123")
  })

  it("redirects legacy path-segment reset links to the legacy fragment and drops extra params", () => {
    const location = resolveLegacyResetRedirectLocation(
      new URL("https://app.example/reset-password/path-tok?foo=bar&lang=en")
    )

    expect(location).toBe("/reset-password#legacy-token=path-tok")
  })

  it.each([
    ["plus and spaces", "a+b c"],
    ["reserved delimiters", "a&b=c#d?e"],
    ["percent-encoded slash", "a%2Fb"],
    ["double-encoded space", "a%2520b"],
    ["unicode", "токен-α"],
    ["malformed percent escape", "%E0%A4%A"],
    ["invalid hex escape", "%ZZ"],
    ["protocol-relative URL", "//evil.example/steal"],
    ["absolute URL", "https://evil.example/steal"],
    ["authority prefix", "@evil.example"],
    ["CRLF characters", "tok\r\nSet-Cookie: bad=1"],
  ])(
    "encodes odd or adversarial query token (%s) safely without open redirect",
    (_label, token) => {
      const url = new URL("https://app.example/reset-password")
      url.searchParams.set("token", token)

      const location = resolveLegacyResetRedirectLocation(url)

      expect(location).not.toBeNull()
      expect(location?.startsWith("/reset-password#legacy-token=")).toBe(true)
      const fragment = location?.slice("/reset-password#".length) ?? ""
      expect(new URLSearchParams(fragment).get("legacy-token")).toBe(token)
    }
  )

  it.each([
    ["encoded slash", "/reset-password/a%2Fb", "a/b"],
    ["encoded space", "/reset-password/a%20b", "a b"],
    ["double-encoded", "/reset-password/a%2520b", "a%20b"],
    ["plus literal", "/reset-password/a+b", "a+b"],
    ["malformed escape", "/reset-password/%E0%A4%A", "%E0%A4%A"],
    ["invalid hex escape", "/reset-password/%ZZ", "%ZZ"],
    ["encoded protocol-relative", "/reset-password/%2F%2Fevil.example", "//evil.example"],
    ["encoded absolute URL", "/reset-password/https%3A%2F%2Fevil.example", "https://evil.example"],
    ["unicode path segment", "/reset-password/%D1%82%D0%BE%D0%BA", "ток"],
  ])(
    "decodes and re-encodes path token (%s) safely without open redirect",
    (_label, path, expectedToken) => {
      const location = resolveLegacyResetRedirectLocation(new URL(`https://app.example${path}`))

      expect(location).not.toBeNull()
      expect(location?.startsWith("/reset-password#legacy-token=")).toBe(true)
      const fragment = location?.slice("/reset-password#".length) ?? ""
      expect(new URLSearchParams(fragment).get("legacy-token")).toBe(expectedToken)
    }
  )

  it("uses the first non-empty token when duplicate query token params are present", () => {
    const location = resolveLegacyResetRedirectLocation(
      new URL("https://app.example/reset-password?token=first-tok&token=second-tok")
    )

    expect(location).toBe("/reset-password#legacy-token=first-tok")
  })

  it.each([
    "https://app.example/reset-password",
    "https://app.example/reset-password?token=",
    "https://app.example/reset-password?other=1",
    "https://app.example/reset-password/",
    "https://app.example/reset-password/a/b",
    "https://app.example/reset-password-help",
    "https://app.example/reset-password-help?token=abc",
    "https://app.example/help/reset-password/tok",
    "https://app.example/login?token=abc",
    "https://app.example/dashboard",
    "https://app.example/",
  ])("leaves non-legacy URL %s untouched", (rawUrl) => {
    expect(resolveLegacyResetRedirectLocation(new URL(rawUrl))).toBeNull()
    expect(createLegacyResetRedirectResponse(new URL(rawUrl))).toBeNull()
  })

  // Caddy's `path` matcher ignores letter case, decodes escapes and merges
  // slashes; its `path_regexp` matcher for the path form is case-sensitive.
  it.each([
    "https://app.example/Reset-Password?token=abc",
    "https://app.example/RESET-PASSWORD?token=abc",
    "https://app.example//reset-password?token=abc",
    "https://app.example/reset%2DPassword?token=abc",
    "https://app.example//reset-password//abc",
  ])("redirects %s as Caddy does", (rawUrl) => {
    expect(resolveLegacyResetRedirectLocation(new URL(rawUrl))).toBe(
      "/reset-password#legacy-token=abc"
    )
  })

  it.each([
    "https://app.example/Reset-Password/abc",
    "https://app.example/reset%ZZpassword?token=abc",
    "https://app.example/reset-password?Token=abc",
  ])("does not redirect %s, which Caddy leaves alone", (rawUrl) => {
    expect(resolveLegacyResetRedirectLocation(new URL(rawUrl))).toBeNull()
  })

  it("builds a 302 no-store no-referrer redirect response with an empty body", async () => {
    const response = createLegacyResetRedirectResponse(
      new URL("https://app.example/reset-password?token=RESP-CANARY&lang=ru")
    )

    expect(response).not.toBeNull()
    expect(response?.status).toBe(302)
    expect(response?.headers.get("location")).toBe("/reset-password#legacy-token=RESP-CANARY")
    expect(response?.headers.get("cache-control")).toBe("no-store")
    expect(response?.headers.get("referrer-policy")).toBe("no-referrer")
    await expect(response?.text()).resolves.toBe("")
  })
})
