import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, describe, expect, it } from "vitest"

import i18n from "@/i18n/config"
import { LanguageProvider, resolveInitialLanguage, useLanguage } from "@/contexts/LanguageContext"

const wrapper = ({ children }: PropsWithChildren) => <LanguageProvider>{children}</LanguageProvider>

const LanguageProbe = () => {
  const { language, setLanguage } = useLanguage()
  return (
    <div>
      <span data-testid="current-lang">{language}</span>
      <button type="button" onClick={() => setLanguage("ru")}>
        Switch to Russian
      </button>
      <button type="button" onClick={() => setLanguage("en")}>
        Switch to English
      </button>
    </div>
  )
}

const clearAllCookies = () => {
  if (!document.cookie) return
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim()
    if (name) {
      document.cookie = `${name}=; Max-Age=0; Path=/`
    }
  }
}

const withRawCookieHeader = (header: string, run: () => void) => {
  const ownDescriptor = Object.getOwnPropertyDescriptor(document, "cookie")
  let current = header
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => current,
    set: (value: string) => {
      current = value
    },
  })
  try {
    run()
  } finally {
    if (ownDescriptor) {
      Object.defineProperty(document, "cookie", ownDescriptor)
    } else {
      Reflect.deleteProperty(document, "cookie")
    }
  }
}

afterEach(async () => {
  cleanup()
  clearAllCookies()
  window.localStorage.clear()
  document.documentElement.removeAttribute("lang")
  document.documentElement.removeAttribute("dir")
  document.documentElement.removeAttribute("data-render-mode")
  document.body.removeAttribute("dir")
  Reflect.deleteProperty(window, "__UE_THEME_INIT_SCRIPT_RAN__")
  Reflect.deleteProperty(window, "__UE_STATIC_SPA_DOCUMENT_MOUNT__")
  Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
  delete globalThis.__ssrI18nGetter__
  await act(async () => {
    await i18n.changeLanguage("en")
  })
})

describe("LanguageContext cookie parsing and hydration reconciliation", () => {
  it("parses ue:language cookie both with and without whitespace after semicolons", () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)

    document.cookie = "other=1; Path=/"
    document.cookie = "ue:language=en; Path=/"
    expect(document.cookie).toContain("other=1; ue:language=en")
    expect(resolveInitialLanguage(i18n)).toBe("en")

    withRawCookieHeader("other=1;ue:language=en", () => {
      expect(resolveInitialLanguage(i18n)).toBe("en")
    })

    withRawCookieHeader("other=1;  ue:language=en", () => {
      expect(resolveInitialLanguage(i18n)).toBe("en")
    })

    withRawCookieHeader("other=1;ue:language=ru;trailing=2", () => {
      expect(resolveInitialLanguage(i18n)).toBe("ru")
    })

    withRawCookieHeader("ue:language=en;trailing=2", () => {
      expect(resolveInitialLanguage(i18n)).toBe("en")
    })
  })

  it("ignores prefix collisions, suffix collisions, and unsupported cookie values", () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)

    document.cookie = "foo_ue:language=en; Path=/"
    expect(resolveInitialLanguage(i18n)).toBe("ru")
    clearAllCookies()

    document.cookie = "ue:language=fr; Path=/"
    expect(resolveInitialLanguage(i18n)).toBe("ru")
    clearAllCookies()

    document.cookie = "ue:language=en_us; Path=/"
    expect(resolveInitialLanguage(i18n)).toBe("ru")
    clearAllCookies()

    withRawCookieHeader("other=1;foo_ue:language=en;ue:language=fr", () => {
      expect(resolveInitialLanguage(i18n)).toBe("ru")
    })
  })

  it("keeps cookie language when themeInitRan is true and localStorage conflicts", async () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)
    document.cookie = "ue:language=ru; Path=/"
    window.localStorage.setItem("ue:language", "en")

    expect(resolveInitialLanguage(i18n)).toBe("ru")

    render(<LanguageProbe />, { wrapper })

    expect(screen.getByTestId("current-lang")).toHaveTextContent("ru")
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute("lang", "ru")
      expect(document.documentElement).toHaveAttribute("dir", "ltr")
      expect(document.body).toHaveAttribute("dir", "ltr")
      expect(window.localStorage.getItem("ue:language")).toBe("ru")
      expect(window.__UE_SELECTED_LANG__).toBe("ru")
      expect(document.cookie).toContain("ue:language=ru")
      expect(i18n.language).toBe("ru")
    })
    expect(screen.getByTestId("current-lang")).toHaveTextContent("ru")
  })

  it("keeps static-spa bootstrap language without deferring to conflicting localStorage", async () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)
    Reflect.set(window, "__UE_STATIC_SPA_DOCUMENT_MOUNT__", true)
    window.__UE_SELECTED_LANG__ = "ru"
    window.localStorage.setItem("ue:language", "en")

    expect(resolveInitialLanguage(i18n)).toBe("ru")

    render(<LanguageProbe />, { wrapper })

    expect(screen.getByTestId("current-lang")).toHaveTextContent("ru")
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute("lang", "ru")
      expect(window.localStorage.getItem("ue:language")).toBe("ru")
      expect(document.cookie).toContain("ue:language=ru")
      expect(i18n.language).toBe("ru")
    })
    expect(screen.getByTestId("current-lang")).toHaveTextContent("ru")
  })

  it("keeps non-fallback static-spa bootstrap language without deferring to localStorage", async () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)
    Reflect.set(window, "__UE_STATIC_SPA_DOCUMENT_MOUNT__", true)
    window.__UE_SELECTED_LANG__ = "en"
    window.localStorage.setItem("ue:language", "ru")

    expect(resolveInitialLanguage(i18n)).toBe("en")

    render(<LanguageProbe />, { wrapper })

    expect(screen.getByTestId("current-lang")).toHaveTextContent("en")
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute("lang", "en")
      expect(window.localStorage.getItem("ue:language")).toBe("en")
      expect(document.cookie).toContain("ue:language=en")
      expect(i18n.language).toBe("en")
    })
  })

  it("falls back to ru on static-spa when __UE_SELECTED_LANG__ is unsupported and ignores __UE_SELECTED_LANG__ on non-static-spa", () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)
    Reflect.set(window, "__UE_STATIC_SPA_DOCUMENT_MOUNT__", true)
    Reflect.set(window, "__UE_SELECTED_LANG__", "fr")
    window.localStorage.setItem("ue:language", "en")

    expect(resolveInitialLanguage(i18n)).toBe("ru")

    Reflect.deleteProperty(window, "__UE_STATIC_SPA_DOCUMENT_MOUNT__")
    window.__UE_SELECTED_LANG__ = "en"
    expect(resolveInitialLanguage(i18n)).toBe("ru")
  })

  it("prefers __UE_SELECTED_LANG__ over conflicting localStorage when themeInitRan is false", async () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", false)
    window.__UE_SELECTED_LANG__ = "ru"
    window.localStorage.setItem("ue:language", "en")

    expect(resolveInitialLanguage(i18n)).toBe("ru")

    render(<LanguageProbe />, { wrapper })

    expect(screen.getByTestId("current-lang")).toHaveTextContent("ru")
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute("lang", "ru")
      expect(window.localStorage.getItem("ue:language")).toBe("ru")
      expect(document.cookie).toContain("ue:language=ru")
      expect(i18n.language).toBe("ru")
    })
    expect(screen.getByTestId("current-lang")).toHaveTextContent("ru")
  })

  it("treats non-boolean truthy __UE_THEME_INIT_SCRIPT_RAN__ values as not ran", () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", "true")
    document.cookie = "ue:language=ru; Path=/"
    window.localStorage.setItem("ue:language", "en")

    expect(resolveInitialLanguage(i18n)).toBe("en")
  })

  it("reconciles stored language once and lets explicit setLanguage persist without snapping back", async () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)
    window.localStorage.setItem("ue:language", "en")

    const { result } = renderHook(() => useLanguage(), { wrapper })

    await waitFor(() => {
      expect(result.current.language).toBe("en")
      expect(document.documentElement).toHaveAttribute("lang", "en")
      expect(document.cookie).toContain("ue:language=en")
      expect(window.localStorage.getItem("ue:language")).toBe("en")
      expect(i18n.language).toBe("en")
    })

    act(() => {
      result.current.setLanguage("ru")
    })

    await waitFor(() => {
      expect(result.current.language).toBe("ru")
      expect(document.documentElement).toHaveAttribute("lang", "ru")
      expect(document.cookie).toContain("ue:language=ru")
      expect(window.localStorage.getItem("ue:language")).toBe("ru")
      expect(window.__UE_SELECTED_LANG__).toBe("ru")
      expect(i18n.language).toBe("ru")
    })
  })

  it("does not re-run initial storage reconciliation when cookie is later cleared before setLanguage", async () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)
    window.localStorage.setItem("ue:language", "en")

    const { result } = renderHook(() => useLanguage(), { wrapper })

    await waitFor(() => {
      expect(result.current.language).toBe("en")
      expect(document.cookie).toContain("ue:language=en")
    })

    // Clear cookie while localStorage still holds "en": a second reconciliation
    // would snap back to "en", whereas one-shot reconciliation honors setLanguage("ru").
    clearAllCookies()
    expect(window.localStorage.getItem("ue:language")).toBe("en")

    act(() => {
      result.current.setLanguage("ru")
    })

    await waitFor(() => {
      expect(result.current.language).toBe("ru")
      expect(document.documentElement).toHaveAttribute("lang", "ru")
      expect(document.cookie).toContain("ue:language=ru")
      expect(window.localStorage.getItem("ue:language")).toBe("ru")
      expect(i18n.language).toBe("ru")
    })
  })

  it("still syncs html[lang], cookie, and i18n when localStorage already matches initial language", async () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)
    window.localStorage.setItem("ue:language", "ru")
    document.documentElement.setAttribute("lang", "en")
    await act(async () => {
      await i18n.changeLanguage("en")
    })
    clearAllCookies()

    render(<LanguageProbe />, { wrapper })

    expect(screen.getByTestId("current-lang")).toHaveTextContent("ru")
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute("lang", "ru")
      expect(document.documentElement).toHaveAttribute("dir", "ltr")
      expect(document.body).toHaveAttribute("dir", "ltr")
      expect(document.cookie).toContain("ue:language=ru")
      expect(window.__UE_SELECTED_LANG__).toBe("ru")
      expect(i18n.language).toBe("ru")
    })
  })

  it("syncs html[lang], cookie, and i18n on initial mount when themeInitRan is false and stored matches initial", async () => {
    window.localStorage.setItem("ue:language", "en")
    document.documentElement.setAttribute("lang", "ru")
    await act(async () => {
      await i18n.changeLanguage("ru")
    })
    clearAllCookies()

    render(<LanguageProbe />, { wrapper })

    expect(screen.getByTestId("current-lang")).toHaveTextContent("en")
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute("lang", "en")
      expect(document.documentElement).toHaveAttribute("dir", "ltr")
      expect(document.body).toHaveAttribute("dir", "ltr")
      expect(document.cookie).toContain("ue:language=en")
      expect(window.__UE_SELECTED_LANG__).toBe("en")
      expect(i18n.language).toBe("en")
    })
  })

  it("honors __UE_SELECTED_LANG__ on static-spa mount after main removes data-render-mode", async () => {
    Reflect.set(window, "__UE_THEME_INIT_SCRIPT_RAN__", true)
    Reflect.set(window, "__UE_STATIC_SPA_DOCUMENT_MOUNT__", true)
    document.documentElement.removeAttribute("data-render-mode")
    window.__UE_SELECTED_LANG__ = "en"
    window.localStorage.clear()

    expect(resolveInitialLanguage(i18n)).toBe("en")

    render(<LanguageProbe />, { wrapper })

    expect(screen.getByTestId("current-lang")).toHaveTextContent("en")
    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute("lang", "en")
    })
  })
})
