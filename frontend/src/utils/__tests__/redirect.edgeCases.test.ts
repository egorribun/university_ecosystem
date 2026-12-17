import { afterEach, describe, expect, it, vi } from "vitest"
import { resolveRedirectPath } from "../redirect"

describe("resolveRedirectPath edge cases", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete (globalThis as { __ssrOriginGetter__?: () => string | undefined }).__ssrOriginGetter__
  })

  it("allows interior spaces while rejecting control characters and encoded control chars", () => {
    expect(resolveRedirectPath("/events/spring concert")).toBe("/events/spring concert")
    expect(resolveRedirectPath("/events?q=%0z")).toBe("/events?q=%0z")
    expect(resolveRedirectPath("/events?q=%1z")).toBe("/events?q=%1z")
    expect(resolveRedirectPath("/events?q=%0a")).toBe("/dashboard")
    expect(resolveRedirectPath("/events?q=%1f")).toBe("/dashboard")
  })

  it("allows percent-encoded slashes in non-leading path segments", () => {
    expect(resolveRedirectPath("/events/%2fitem")).toBe("/events/%2fitem")
    expect(resolveRedirectPath("/%2fitem")).toBe("/dashboard")
  })

  it("rejects same-origin absolute URLs containing username or password credentials", () => {
    const origin = window.location.origin
    const parsed = new URL(origin)
    const userOnly = `${parsed.protocol}//user@${parsed.host}/events`
    const passOnly = `${parsed.protocol}//:pass@${parsed.host}/events`
    const both = `${parsed.protocol}//user:pass@${parsed.host}/events`

    expect(resolveRedirectPath(userOnly)).toBe("/dashboard")
    expect(resolveRedirectPath(passOnly)).toBe("/dashboard")
    expect(resolveRedirectPath(both)).toBe("/dashboard")
  })

  it("rejects non-http(s) protocols even when their origin matches the SSR origin getter", () => {
    vi.stubGlobal("window", undefined)
    ;(globalThis as { __ssrOriginGetter__?: () => string | undefined }).__ssrOriginGetter__ = () =>
      "ws://campus.example.edu"

    expect(resolveRedirectPath("ws://campus.example.edu/events")).toBe("/dashboard")
  })
})
