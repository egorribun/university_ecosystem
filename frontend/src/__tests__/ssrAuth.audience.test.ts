// @vitest-environment node
import { createServer } from "node:http"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { exportJWK, generateKeyPair, SignJWT } from "jose"

const issuer = "https://issuer.example.test"
const defaultAudience = "university-ecosystem-api"
const operatorAudience = "campus-api.example.test"

let privateKey: CryptoKey
let jwksServer: ReturnType<typeof createServer>
let validateJwt: typeof import("../ssrAuth").validateJwt
let SSR_AUTH_UNAUTH: typeof import("../ssrAuth").SSR_AUTH_UNAUTH
let setJwtVerifyOverrideForTests: typeof import("../ssrAuth")._setJwtVerifyOverrideForTests

async function signedToken(audience?: string | string[]): Promise<string> {
  const jwt = new SignJWT({ role: "admin" })
    .setProtectedHeader({ alg: "RS256", kid: "ssr-audience-key" })
    .setSubject("ssr-audience-test-user")
    .setIssuer(issuer)
    .setIssuedAt()
    .setExpirationTime("2m")
  if (audience !== undefined) jwt.setAudience(audience)
  return jwt.sign(privateKey)
}

const signedIn = { isAuth: true, user: { role: "admin" }, loading: false }

describe("ssrAuth audience validation with real jose and local JWKS", () => {
  beforeAll(async () => {
    const keys = await generateKeyPair("RS256")
    privateKey = keys.privateKey
    const publicJwk = Object.assign(await exportJWK(keys.publicKey), {
      alg: "RS256",
      kid: "ssr-audience-key",
      use: "sig",
    })

    jwksServer = createServer((request, response) => {
      if (request.url !== "/.well-known/jwks.json") {
        response.writeHead(404).end()
        return
      }
      response
        .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ keys: [publicJwk] }))
    })
    await new Promise<void>((resolve, reject) => {
      jwksServer.once("error", reject)
      jwksServer.listen(0, "127.0.0.1", resolve)
    })
    const address = jwksServer.address()
    if (!address || typeof address === "string") throw new Error("local JWKS server did not bind")
    vi.stubEnv("BACKEND_ORIGIN", `http://127.0.0.1:${address.port}`)

    vi.resetModules()
    const ssrAuth = await import("../ssrAuth")
    validateJwt = ssrAuth.validateJwt
    SSR_AUTH_UNAUTH = ssrAuth.SSR_AUTH_UNAUTH
    setJwtVerifyOverrideForTests = ssrAuth._setJwtVerifyOverrideForTests
  })

  beforeEach(() => {
    setJwtVerifyOverrideForTests(null)
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("JWT_ISSUER", issuer)
    vi.stubEnv("JWT_AUDIENCE", operatorAudience)
  })

  afterAll(async () => {
    setJwtVerifyOverrideForTests(null)
    vi.unstubAllEnvs()
    if (jwksServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        jwksServer.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })

  it("accepts only the audience the server was started with", async () => {
    await expect(validateJwt(await signedToken(operatorAudience))).resolves.toEqual(signedIn)
    await expect(validateJwt(await signedToken(defaultAudience))).resolves.toEqual(SSR_AUTH_UNAUTH)
  })

  it.each([
    ["no audience claim", undefined],
    ["only other audiences", ["another-api", `${operatorAudience}.evil.test`]],
  ])("rejects a signed token with %s", async (_case, audience) => {
    await expect(validateJwt(await signedToken(audience))).resolves.toEqual(SSR_AUTH_UNAUTH)
  })

  it("strips the value's edges like the backend's str.strip", async () => {
    vi.stubEnv("JWT_AUDIENCE", ` \u0085\u001C${operatorAudience}\u001F\u3000 `)

    await expect(validateJwt(await signedToken(operatorAudience))).resolves.toEqual(signedIn)
  })

  it("uses the backend settings default when JWT_AUDIENCE is absent", async () => {
    vi.stubEnv("JWT_AUDIENCE", undefined)

    await expect(validateJwt(await signedToken(defaultAudience))).resolves.toEqual(signedIn)
    await expect(validateJwt(await signedToken(operatorAudience))).resolves.toEqual(SSR_AUTH_UNAUTH)
  })

  it("takes no audience from the build-time value of the browser bundle", async () => {
    vi.stubEnv("VITE_JWT_AUDIENCE", "build-time-api")

    await expect(validateJwt(await signedToken("build-time-api"))).resolves.toEqual(SSR_AUTH_UNAUTH)
    await expect(validateJwt(await signedToken(operatorAudience))).resolves.toEqual(signedIn)

    vi.stubEnv("JWT_AUDIENCE", undefined)

    await expect(validateJwt(await signedToken("build-time-api"))).resolves.toEqual(SSR_AUTH_UNAUTH)
    await expect(validateJwt(await signedToken(defaultAudience))).resolves.toEqual(signedIn)
  })

  it.each([
    ["empty", ""],
    ["blank", " \u0085\u001C\u001F"],
    ["split by a control character", "campus\u001Fapi"],
    ["longer than 512 characters", "a".repeat(513)],
  ])("fails closed before verification when JWT_AUDIENCE is %s", async (_case, value) => {
    vi.stubEnv("JWT_AUDIENCE", value)
    const verify = vi.fn(async () => ({
      payload: { sub: "misconfigured-user", iss: issuer, aud: defaultAudience },
    }))
    setJwtVerifyOverrideForTests(verify)

    await expect(validateJwt("misconfigured-audience-token")).resolves.toEqual(SSR_AUTH_UNAUTH)
    expect(verify).not.toHaveBeenCalled()
  })
})
