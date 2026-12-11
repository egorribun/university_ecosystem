import { describe, expect, it, vi } from "vitest"
import { validateRequestBody, validateResponseBody } from "@/tests/contractValidator"

describe("OpenAPI contractValidator & global test baselines", () => {
  it("validates unprefixed api.* paths against /api/v1 OpenAPI templates", () => {
    expect(() =>
      validateResponseBody({
        path: "/spotify/now-playing",
        method: "GET",
        statusCode: 200,
        body: {
          is_playing: false,
          item: null,
          progress_ms: 0,
        },
      })
    ).toThrow(/\[Contract\] Response body violation/)
  })

  it("accepts schema-compliant unprefixed responses for spotify, mfa, and register", () => {
    expect(() =>
      validateResponseBody({
        path: "/spotify/now-playing",
        method: "GET",
        statusCode: 200,
        body: {
          is_playing: false,
          track_id: null,
          track_name: null,
          artists: [],
          album_name: null,
          album_image_url: null,
          track_url: null,
          preview_url: null,
          duration_ms: null,
          progress_ms: 0,
          fetched_at: new Date().toISOString(),
        },
      })
    ).not.toThrow()

    expect(() =>
      validateResponseBody({
        path: "/auth/mfa/totp/uuid-1",
        method: "DELETE",
        statusCode: 200,
        body: {
          disabled: true,
          mfa_default_method: null,
          mfa_required: false,
        },
      })
    ).not.toThrow()

    expect(() =>
      validateResponseBody({
        path: "/auth/register",
        method: "POST",
        statusCode: 200,
        body: { status: "ok" },
      })
    ).not.toThrow()
  })

  it("rejects invalid unprefixed request bodies against OpenAPI schemas", () => {
    expect(() =>
      validateRequestBody({
        path: "/auth/register",
        method: "POST",
        body: { email: 12345 },
      })
    ).toThrow(/\[Contract\] Request body violation/)
  })

  it("keeps global DOM/URL/Canvas baselines as plain functions rather than shared vi.fn spies", () => {
    expect(vi.isMockFunction(globalThis.URL.createObjectURL)).toBe(false)
    expect(vi.isMockFunction(globalThis.URL.revokeObjectURL)).toBe(false)
    expect(vi.isMockFunction(window.scrollTo)).toBe(false)
    expect(vi.isMockFunction(HTMLCanvasElement.prototype.getContext)).toBe(false)
  })

  it("validates default MSW handlers through setupTests without contract violations", async () => {
    const getPaths = [
      "/spotify/now-playing",
      "/spotify/auth-url",
      "/users/me",
      "/stories",
      "/news",
      "/events",
      "/auth/sessions",
      "/auth/mfa/totp",
      "/auth/session/signing-key",
      "/notifications/admin/dead-letter",
    ]
    for (const path of getPaths) {
      const response = await fetch(`http://localhost${path}`)
      expect(response.ok, `GET ${path} should succeed`).toBe(true)
    }
    const stepUp = await fetch("http://localhost/auth/mfa/step-up", { method: "POST" })
    expect(stepUp.status).toBe(202)
    const wsTicket = await fetch("http://localhost/ws/ticket", { method: "POST" })
    expect(wsTicket.status).toBe(201)
  })
})
