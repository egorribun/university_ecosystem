/**
 * @fileoverview polish — direct unit tests for `resolveLoaderLang`.
 *
 * Closes part of the vitest-delta-zero honesty caveat. The helper's
 * dual-path (SSR via globalThis getter / client via localStorage) needs
 * explicit coverage because the loader path differs from existing usage
 * patterns in the codebase.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { resolveLoaderLang } from "../loaderLang"

describe("resolveLoaderLang", () => {
  const ORIGINAL_GETTER = globalThis.__ssrLangGetter__

  beforeEach(() => {
    // Reset any test-installed getter from prior test
    globalThis.__ssrLangGetter__ = ORIGINAL_GETTER
    // Clear localStorage between tests so client-path scenarios are isolated.
    // jsdom defines localStorage so this is safe; tests below explicitly cover
    // the typeof window === "undefined" branch via getter manipulation.
    try {
      localStorage.clear()
    } catch {
      // private-browsing path; tests cover this explicitly
    }
    document.cookie = "ue:language=; Max-Age=0; Path=/"
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    globalThis.__ssrLangGetter__ = ORIGINAL_GETTER
    document.cookie = "ue:language=; Max-Age=0; Path=/"
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
    vi.restoreAllMocks()
  })

  // ---------------------------------------------------------------------------
  // SSR path — globalThis.__ssrLangGetter__ populated by server.ts
  // ---------------------------------------------------------------------------

  it("returns 'ru' from SSR getter when cookie is 'ru'", () => {
    globalThis.__ssrLangGetter__ = () => "ru"
    expect(resolveLoaderLang()).toBe("ru")
  })

  it("returns 'en' from SSR getter when cookie is 'en'", () => {
    globalThis.__ssrLangGetter__ = () => "en"
    expect(resolveLoaderLang()).toBe("en")
  })

  it("falls through to client path when SSR getter returns undefined", () => {
    globalThis.__ssrLangGetter__ = () => undefined
    localStorage.setItem("ue:language", "en")
    expect(resolveLoaderLang()).toBe("en")
  })

  // ---------------------------------------------------------------------------
  // Client path — localStorage `ue:language` mirror
  // ---------------------------------------------------------------------------

  it("returns 'ru' from localStorage when getter is undefined", () => {
    globalThis.__ssrLangGetter__ = undefined
    localStorage.setItem("ue:language", "ru")
    expect(resolveLoaderLang()).toBe("ru")
  })

  it("returns 'en' from localStorage when getter is undefined", () => {
    globalThis.__ssrLangGetter__ = undefined
    localStorage.setItem("ue:language", "en")
    expect(resolveLoaderLang()).toBe("en")
  })

  it("falls back to 'ru' when localStorage has unsupported value", () => {
    globalThis.__ssrLangGetter__ = undefined
    localStorage.setItem("ue:language", "fr") // unsupported lang
    expect(resolveLoaderLang()).toBe("ru")
  })

  it("falls back to 'ru' when localStorage has empty string", () => {
    globalThis.__ssrLangGetter__ = undefined
    localStorage.setItem("ue:language", "")
    expect(resolveLoaderLang()).toBe("ru")
  })

  it("falls back to 'ru' when localStorage key is absent", () => {
    globalThis.__ssrLangGetter__ = undefined
    // Don't set the key
    expect(resolveLoaderLang()).toBe("ru")
  })

  // ---------------------------------------------------------------------------
  // Defensive — try/catch around localStorage (Safari private-browsing pattern)
  // ---------------------------------------------------------------------------

  it("falls back to 'ru' when localStorage.getItem throws (private-browsing)", () => {
    globalThis.__ssrLangGetter__ = undefined
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Safari private browsing — quota exceeded")
    })

    expect(resolveLoaderLang()).toBe("ru")

    spy.mockRestore()
  })

  // ---------------------------------------------------------------------------
  // Priority — SSR path takes precedence over client path
  // ---------------------------------------------------------------------------

  it("SSR getter result wins over localStorage when both are set", () => {
    globalThis.__ssrLangGetter__ = () => "en"
    localStorage.setItem("ue:language", "ru") // would otherwise resolve to "ru"
    expect(resolveLoaderLang()).toBe("en")
  })

  it("returns 'en' from the ue:language cookie when localStorage is empty or unavailable", () => {
    globalThis.__ssrLangGetter__ = undefined
    document.cookie = "ue:language=en; Path=/"
    expect(resolveLoaderLang()).toBe("en")

    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Safari private browsing — quota exceeded")
    })
    try {
      expect(resolveLoaderLang()).toBe("en")
    } finally {
      spy.mockRestore()
    }
  })

  it("returns 'en' from __UE_SELECTED_LANG__ when cookie and localStorage are absent", () => {
    globalThis.__ssrLangGetter__ = undefined
    window.__UE_SELECTED_LANG__ = "en"
    expect(resolveLoaderLang()).toBe("en")
  })

  it("returns 'ru' from __UE_SELECTED_LANG__ when cookie and localStorage are absent", () => {
    globalThis.__ssrLangGetter__ = undefined
    window.__UE_SELECTED_LANG__ = "ru"
    expect(resolveLoaderLang()).toBe("ru")
  })

  it("prefers the ue:language cookie over __UE_SELECTED_LANG__ and localStorage", () => {
    globalThis.__ssrLangGetter__ = undefined
    document.cookie = "ue:language=ru; Path=/"
    window.__UE_SELECTED_LANG__ = "en"
    localStorage.setItem("ue:language", "en")
    expect(resolveLoaderLang()).toBe("ru")
  })

  it("prefers live localStorage over boot-time __UE_SELECTED_LANG__ when cookie is absent", () => {
    globalThis.__ssrLangGetter__ = undefined
    window.__UE_SELECTED_LANG__ = "ru"
    localStorage.setItem("ue:language", "en")
    expect(resolveLoaderLang()).toBe("en")

    window.__UE_SELECTED_LANG__ = "en"
    localStorage.setItem("ue:language", "ru")
    expect(resolveLoaderLang()).toBe("ru")
  })

  it("falls through to localStorage when cookie and __UE_SELECTED_LANG__ are unsupported", () => {
    globalThis.__ssrLangGetter__ = undefined
    document.cookie = "ue:language=fr; Path=/"
    Reflect.set(window, "__UE_SELECTED_LANG__", "fr")
    localStorage.setItem("ue:language", "en")
    expect(resolveLoaderLang()).toBe("en")

    localStorage.removeItem("ue:language")
    expect(resolveLoaderLang()).toBe("ru")
  })

  it("falls through cleanly when document is undefined", () => {
    globalThis.__ssrLangGetter__ = undefined
    localStorage.setItem("ue:language", "en")
    vi.stubGlobal("document", undefined)
    try {
      expect(resolveLoaderLang()).toBe("en")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("falls back cleanly when document.cookie throws a SecurityError", () => {
    globalThis.__ssrLangGetter__ = undefined
    const ownCookieDescriptor = Object.getOwnPropertyDescriptor(document, "cookie")
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError")
      },
    })
    try {
      localStorage.setItem("ue:language", "en")
      expect(resolveLoaderLang()).toBe("en")

      localStorage.removeItem("ue:language")
      expect(resolveLoaderLang()).toBe("ru")
    } finally {
      if (ownCookieDescriptor) {
        Object.defineProperty(document, "cookie", ownCookieDescriptor)
      } else {
        Reflect.deleteProperty(document, "cookie")
      }
    }
  })

  it("ignores cookie names with prefix or suffix collisions", () => {
    globalThis.__ssrLangGetter__ = undefined
    try {
      document.cookie = "foo_ue:language=en; Path=/"
      expect(resolveLoaderLang()).toBe("ru")

      document.cookie = "foo_ue:language=; Max-Age=0; Path=/"
      document.cookie = "ue:language=en_us; Path=/"
      expect(resolveLoaderLang()).toBe("ru")
    } finally {
      document.cookie = "foo_ue:language=; Max-Age=0; Path=/"
      document.cookie = "ue:language=; Max-Age=0; Path=/"
    }
  })
})
