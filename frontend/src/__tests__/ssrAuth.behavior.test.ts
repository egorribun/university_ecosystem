import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  _setJwtVerifyOverrideForTests,
  extractAuthFromRequest,
  SSR_AUTH_UNAUTH,
  validateJwt,
} from "@/ssrAuth"

describe("ssrAuth issuer boundary and claim verification behavior", () => {
  beforeEach(() => {
    _setJwtVerifyOverrideForTests(null)
    vi.unstubAllEnvs()
    vi.stubEnv("NODE_ENV", "test")
    vi.stubEnv("JWT_ISSUER", "university-ecosystem")
  })

  afterEach(() => {
    _setJwtVerifyOverrideForTests(null)
    vi.unstubAllEnvs()
  })

  it("accepts an interior ASCII space (0x20) in JWT_ISSUER while stripping outer whitespace", async () => {
    vi.stubEnv("JWT_ISSUER", "  university ecosystem  ")
    const verify = vi.fn(async (token: string) => ({
      payload: {
        sub: `user:${token}`,
        iss: "university ecosystem",
        role: "student",
      },
    }))
    _setJwtVerifyOverrideForTests(verify)

    const auth = await validateJwt("token-space-issuer")

    expect(verify).toHaveBeenCalledWith("token-space-issuer")
    expect(auth).toEqual({
      isAuth: true,
      user: { role: "student" },
      loading: false,
    })
  })

  it("rejects an interior ASCII control character (0x1F) in JWT_ISSUER before verification", async () => {
    vi.stubEnv("JWT_ISSUER", "university\u001Fecosystem")
    const verify = vi.fn(async () => ({
      payload: {
        sub: "user-1",
        iss: "university\u001Fecosystem",
        role: "admin",
      },
    }))
    _setJwtVerifyOverrideForTests(verify)

    await expect(validateJwt("token-ctrl-issuer")).resolves.toEqual(SSR_AUTH_UNAUTH)
    expect(verify).not.toHaveBeenCalled()
  })

  it.each([
    ["a foreign issuer", "https://foreign.example.invalid"],
    ["a missing issuer", undefined],
  ])(
    "fails closed when the verified payload carries %s even with a valid subject",
    async (_label, iss) => {
      vi.stubEnv("JWT_ISSUER", "university-ecosystem")
      _setJwtVerifyOverrideForTests(async () => ({
        payload: {
          sub: "user-1",
          role: "admin",
          ...(iss !== undefined ? { iss } : {}),
        },
      }))

      await expect(validateJwt("token-wrong-iss")).resolves.toEqual(SSR_AUTH_UNAUTH)
    }
  )

  it("rejects extractAuthFromRequest when the decoded access_token_v2 payload issuer mismatches", async () => {
    vi.stubEnv("JWT_ISSUER", "university ecosystem")
    const verify = vi.fn(async () => ({
      payload: {
        sub: "user-2",
        role: "teacher",
        iss: "other ecosystem",
      },
    }))
    _setJwtVerifyOverrideForTests(verify)

    const request = new Request("http://localhost/dashboard", {
      headers: { Cookie: "access_token_v2=tok%2E123; ue-mode=dark" },
    })

    await expect(extractAuthFromRequest(request)).resolves.toEqual(SSR_AUTH_UNAUTH)
    expect(verify).toHaveBeenCalledWith("tok.123")
  })
})
