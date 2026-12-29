import { describe, expect, it } from "vitest"
import { resolveRedirectPath } from "../redirect"

/**
 * Unit tests for `resolveRedirectPath`.
 *
 * Covers race-regression scenarios + security (cross-origin) + malformed-URL
 * fallback. Pairs with extended Login.test.tsx + _public.test.tsx integration
 * tests that exercise the full useLoginFlow → navigate chain.
 */

describe("resolveRedirectPath", () => {
  it("returns absolute URL pathname for same-origin (writer-canonical case)", () => {
    // _auth.tsx:47 writes `redirect: location.href` = full URL like
    // "http://localhost/events"; helper extracts the pathname.
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "http://localhost" },
    })
    expect(resolveRedirectPath("http://localhost/events")).toBe("/events")
    expect(resolveRedirectPath("http://localhost/news/article-123")).toBe("/news/article-123")
    expect(resolveRedirectPath("http://localhost/schedule")).toBe("/schedule")
  })

  it("returns relative path verbatim", () => {
    // Defensive — supports hand-written or test-injected relative paths
    expect(resolveRedirectPath("/events")).toBe("/events")
    expect(resolveRedirectPath("/news/article-123")).toBe("/news/article-123")
    expect(resolveRedirectPath("/dashboard")).toBe("/dashboard")
  })

  it("returns fallback for cross-origin URL (security)", () => {
    // Open-redirect attack vector — attacker injects ?redirect=http://evil.com/x
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "http://localhost" },
    })
    expect(resolveRedirectPath("http://evil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("https://attacker.example/login")).toBe("/dashboard")
  })

  it("returns fallback for protocol-relative URL (security)", () => {
    // `//evil.com/x` is protocol-relative — browser inherits scheme from page
    // and treats as cross-origin. URL constructor with no base throws here.
    expect(resolveRedirectPath("//evil.com/phishing")).toBe("/dashboard")
  })

  it("rejects backslash-prefixed paths, encoded slashes, control chars, and userinfo URLs", () => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "http://localhost" },
    })

    expect(resolveRedirectPath("/\\evil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("/\\\\evil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("/\t/evil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("/%2fevil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("/%5cevil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("/%252fevil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("/%255cevil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("/%09/evil.com")).toBe("/dashboard")
    expect(resolveRedirectPath("/%00/evil.com")).toBe("/dashboard")
    expect(resolveRedirectPath("/%1f/evil.com")).toBe("/dashboard")
    expect(resolveRedirectPath("/%7f/evil.com")).toBe("/dashboard")
    expect(resolveRedirectPath("/\u007fevil.com")).toBe("/dashboard")
    expect(resolveRedirectPath("/foo\\bar")).toBe("/dashboard")
    expect(resolveRedirectPath("http://localhost//evil.com")).toBe("/dashboard")
    expect(resolveRedirectPath("http://localhost/%2fevil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("http://localhost/%5cevil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("http://localhost/%252fevil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("http://localhost/%255cevil.com/phishing")).toBe("/dashboard")
    expect(resolveRedirectPath("http://localhost/%09/evil.com")).toBe("/dashboard")
    expect(resolveRedirectPath(" http://localhost/events")).toBe("/dashboard")
    expect(resolveRedirectPath(" /events")).toBe("/dashboard")
    expect(resolveRedirectPath("   ")).toBe("/dashboard")
    expect(resolveRedirectPath(["https://user", "pass@localhost/events"].join(":"))).toBe(
      "/dashboard"
    )
    expect(resolveRedirectPath("blob:http://localhost/uuid")).toBe("/dashboard")
  })

  it.each([
    "/..//login",
    "/..//evil.com",
    "/.//reset-password?from=mail",
    "/%2e%2e//register",
    "/events/../%2f/login",
  ])("returns fallback for %s, whose resolved path starts with two slashes", (target) => {
    expect(resolveRedirectPath(target)).toBe("/dashboard")
  })

  it.each(["/events//item", "/events/../news", "/news/%2e%2e/events", "/events/%2f%2fitem"])(
    "keeps %s, whose resolved path starts with one slash",
    (target) => {
      expect(resolveRedirectPath(target)).toBe(target)
    }
  )

  it("preserves query and hash fragments for same-origin deep links", () => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "http://localhost" },
    })

    expect(resolveRedirectPath("http://localhost/events?view=agenda#today")).toBe(
      "/events?view=agenda#today"
    )
  })

  it("returns fallback for malformed URL", () => {
    expect(resolveRedirectPath("not-a-url")).toBe("/dashboard")
    expect(resolveRedirectPath("javascript:alert(1)")).toBe("/dashboard") // XSS attempt
    expect(resolveRedirectPath("http:///")).toBe("/dashboard") // missing host
  })

  it("returns fallback for non-string input", () => {
    expect(resolveRedirectPath(undefined)).toBe("/dashboard")
    expect(resolveRedirectPath(null)).toBe("/dashboard")
    expect(resolveRedirectPath(123)).toBe("/dashboard")
    expect(resolveRedirectPath({})).toBe("/dashboard")
    expect(resolveRedirectPath([])).toBe("/dashboard")
  })

  it("returns fallback for empty string", () => {
    expect(resolveRedirectPath("")).toBe("/dashboard")
  })

  it("respects custom fallback", () => {
    expect(resolveRedirectPath(undefined, "/")).toBe("/")
    expect(resolveRedirectPath("not-a-url", "/login")).toBe("/login")
    expect(resolveRedirectPath("http://evil.com/x", "/")).toBe("/")
  })

  it("returns fallback when same-origin URL has empty pathname", () => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "http://localhost" },
    })
    // URL constructor sets pathname to "/" for "http://localhost" (no path)
    // — that's a valid pathname, not empty, so should return "/"
    expect(resolveRedirectPath("http://localhost")).toBe("/")
    expect(resolveRedirectPath("http://localhost/")).toBe("/")
  })

  it("rejects auth routes to prevent post-login self-redirect loops", () => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "http://localhost" },
    })

    for (const loopingTarget of [
      "/login",
      "/login?redirect=/events",
      "/LOGIN",
      "/register",
      "/forgot-password",
      "/reset-password",
      "/reset-password/token-123",
      "/%6cogin",
      "/%2e%2e/login",
      "/events/../login",
      "http://localhost/login",
      "http://localhost/register?invite=1",
    ]) {
      expect(resolveRedirectPath(loopingTarget)).toBe("/dashboard")
    }
  })

  it("rejects malformed percent-encoding and decoded unsafe characters in relative redirect paths", () => {
    expect(resolveRedirectPath("/events/%ZZ")).toBe("/dashboard")
    expect(resolveRedirectPath("/foo%5cbar")).toBe("/dashboard")
  })
})
