import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { readSsrAuthHint } from "@/hooks/auth/ssrAuthHint"
import type { SsrAuthState } from "@/ssrAuth"

describe("readSsrAuthHint boundary & precedence contracts", () => {
  let originalGetter: typeof globalThis.__ssrAuthGetter__ | undefined

  beforeEach(() => {
    originalGetter = globalThis.__ssrAuthGetter__
    delete (globalThis as { __ssrAuthGetter__?: unknown }).__ssrAuthGetter__
    document.body.innerHTML = ""
  })

  afterEach(() => {
    if (originalGetter) {
      globalThis.__ssrAuthGetter__ = originalGetter
    } else {
      delete (globalThis as { __ssrAuthGetter__?: unknown }).__ssrAuthGetter__
    }
    document.body.innerHTML = ""
  })

  it.each(["authenticated: teacher", "authenticated:teacher ", "authenticated:admin\n"])(
    "rejects DOM auth marker with leading or trailing whitespace: %j",
    (marker) => {
      const root = document.createElement("div")
      root.id = "root"
      root.setAttribute("data-ssr-auth", marker)
      document.body.append(root)

      expect(readSsrAuthHint()).toBeUndefined()
    }
  )

  it("returns undefined when #root exists without a data-ssr-auth attribute", () => {
    const root = document.createElement("div")
    root.id = "root"
    document.body.append(root)

    expect(readSsrAuthHint()).toBeUndefined()
  })

  it("prefers an unauthenticated server getter over a stale authenticated DOM marker", () => {
    const root = document.createElement("div")
    root.id = "root"
    root.setAttribute("data-ssr-auth", "authenticated:admin")
    document.body.append(root)

    const unauth: SsrAuthState = { isAuth: false, user: null, loading: false }
    globalThis.__ssrAuthGetter__ = () => unauth

    expect(readSsrAuthHint()).toEqual(unauth)
  })
})
