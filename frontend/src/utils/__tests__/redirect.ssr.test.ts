/** @vitest-environment node */

import { afterEach, describe, expect, it, vi } from "vitest"
import { resolveRedirectPath } from "../redirect"

describe("resolveRedirectPath without a window (SSR)", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("rejects absolute URLs when SSR origin is unavailable and preserves relative paths", () => {
    expect(resolveRedirectPath("https://other.test/events?tab=my#top")).toBe("/dashboard")
    expect(resolveRedirectPath("/events?tab=my#top")).toBe("/events?tab=my#top")
  })

  it("validates absolute URLs against __ssrOriginGetter__ when available", () => {
    vi.stubGlobal("__ssrOriginGetter__", () => "https://app.test")

    expect(resolveRedirectPath("https://app.test/events?tab=my#top")).toBe("/events?tab=my#top")
    expect(resolveRedirectPath("https://other.test/events?tab=my#top")).toBe("/dashboard")
    expect(resolveRedirectPath("https://app.test/login")).toBe("/dashboard")
  })

  it("still falls back for malformed, empty, and encoded-slash redirects", () => {
    expect(resolveRedirectPath("")).toBe("/dashboard")
    expect(resolveRedirectPath("http://")).toBe("/dashboard")
    expect(resolveRedirectPath("https://other.test/%2fevil.com")).toBe("/dashboard")
    expect(resolveRedirectPath("https://other.test/%5cevil.com")).toBe("/dashboard")
    expect(resolveRedirectPath(" https://other.test/events")).toBe("/dashboard")
  })
})
