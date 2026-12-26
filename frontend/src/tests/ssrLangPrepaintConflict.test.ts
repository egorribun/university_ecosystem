import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { runInContext } from "node:vm"
import { JSDOM } from "jsdom"
import { expect, it } from "vitest"

import { extractLangFromRequest } from "@/ssrTheme"

const script = readFileSync(resolve(process.cwd(), "public/theme-init.js"), "utf8")

function runPrepaintScript(options: {
  renderMode?: "static-spa"
  cookie?: string
  storedLang?: string
}) {
  const attrs = options.renderMode ? ` data-render-mode="${options.renderMode}"` : ""
  const dom = new JSDOM(`<!doctype html><html${attrs}><head></head></html>`, {
    url: "https://example.test/",
    runScripts: "outside-only",
  })

  try {
    if (options.cookie !== undefined) {
      dom.window.document.cookie = `${options.cookie}; Path=/`
    }
    if (options.storedLang !== undefined) {
      dom.window.localStorage.setItem("ue:language", options.storedLang)
    }
    Object.defineProperty(dom.window, "matchMedia", {
      configurable: true,
      value: () => ({ matches: false }),
    })

    runInContext(script, dom.getInternalVMContext(), { timeout: 1000 })

    return {
      htmlLang: dom.window.document.documentElement.lang,
      selectedLang: Reflect.get(dom.window, "__UE_SELECTED_LANG__"),
      storedLang: dom.window.localStorage.getItem("ue:language"),
    }
  } finally {
    dom.window.close()
  }
}

it("ignores stored language on an SSR document when the language cookie is absent", () => {
  const request = new Request("https://example.test/")
  expect(extractLangFromRequest(request)).toBe("ru")

  const result = runPrepaintScript({ storedLang: "en" })

  expect(result.htmlLang).toBe("ru")
  expect(result.selectedLang).toBe("ru")
  expect(result.storedLang).toBe("en")
})

it("reads stored language on the static SPA shell when the language cookie is absent", () => {
  const english = runPrepaintScript({ renderMode: "static-spa", storedLang: "en" })
  expect(english.htmlLang).toBe("en")
  expect(english.selectedLang).toBe("en")
  expect(english.storedLang).toBe("en")

  const fallback = runPrepaintScript({ renderMode: "static-spa", storedLang: "de" })
  expect(fallback.htmlLang).toBe("ru")
  expect(fallback.selectedLang).toBe("ru")
  expect(fallback.storedLang).toBe("de")
})

it("prefers the language cookie on both SSR and static SPA shell documents", () => {
  const request = new Request("https://example.test/", {
    headers: { cookie: "ue:language=en" },
  })
  expect(extractLangFromRequest(request)).toBe("en")

  const ssr = runPrepaintScript({ cookie: "ue:language=en", storedLang: "ru" })
  expect(ssr.htmlLang).toBe("en")
  expect(ssr.selectedLang).toBe("en")
  expect(ssr.storedLang).toBe("ru")

  const spa = runPrepaintScript({
    renderMode: "static-spa",
    cookie: "ue:language=ru",
    storedLang: "en",
  })
  expect(spa.htmlLang).toBe("ru")
  expect(spa.selectedLang).toBe("ru")
  expect(spa.storedLang).toBe("en")
})
