import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { resolveLoaderLang } from "../loaderLang"

const withDocumentCookie = (value: string, run: () => void): void => {
  const ownCookieDescriptor = Object.getOwnPropertyDescriptor(document, "cookie")
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => value,
  })
  try {
    run()
  } finally {
    if (ownCookieDescriptor) {
      Object.defineProperty(document, "cookie", ownCookieDescriptor)
    } else {
      Reflect.deleteProperty(document, "cookie")
    }
  }
}

describe("resolveLoaderLang cookie separator edge cases", () => {
  const ORIGINAL_GETTER = globalThis.__ssrLangGetter__

  beforeEach(() => {
    globalThis.__ssrLangGetter__ = undefined
    localStorage.clear()
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
  })

  afterEach(() => {
    globalThis.__ssrLangGetter__ = ORIGINAL_GETTER
    localStorage.clear()
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
  })

  it("parses ue:language following another cookie with no space after semicolon", () => {
    withDocumentCookie("theme=dark;ue:language=en", () => {
      expect(resolveLoaderLang()).toBe("en")
    })
  })

  it("parses ue:language following another cookie with a space after semicolon", () => {
    withDocumentCookie("theme=dark; ue:language=en", () => {
      expect(resolveLoaderLang()).toBe("en")
    })
  })
})
