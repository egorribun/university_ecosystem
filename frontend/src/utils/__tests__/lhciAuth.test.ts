import { describe, expect, it } from "vitest"
import { isLhciSignedOutPath, isLhciSignedOutRender } from "../lhciAuth"

describe("isLhciSignedOutPath", () => {
  it.each([
    "/login",
    "/login/",
    "/LOGIN",
    "/register",
    "/forgot-password",
    "/reset-password",
    "/reset-password/some-token",
  ])("audits the public auth page %s signed out", (pathname) => {
    expect(isLhciSignedOutPath(pathname)).toBe(true)
  })

  it.each(["/", "/dashboard", "/news/", "/404/", "/loginx", "/admin/login", "/settings"])(
    "keeps the audit identity on %s",
    (pathname) => {
      expect(isLhciSignedOutPath(pathname)).toBe(false)
    }
  )
})

describe("isLhciSignedOutRender", () => {
  it("follows the browser address over the server hint", () => {
    expect(isLhciSignedOutRender("/login", { isAuth: true })).toBe(true)
    expect(isLhciSignedOutRender("/dashboard", { isAuth: false })).toBe(false)
  })

  it("follows the server hint where there is no address", () => {
    expect(isLhciSignedOutRender(undefined, { isAuth: false })).toBe(true)
    expect(isLhciSignedOutRender(undefined, { isAuth: true })).toBe(false)
    expect(isLhciSignedOutRender(undefined, undefined)).toBe(false)
  })
})
