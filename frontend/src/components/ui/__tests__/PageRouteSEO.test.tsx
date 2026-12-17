import { render } from "@testing-library/react"
import { createInstance, type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enAuth from "@/i18n/locales/en/auth.json"
import enMessenger from "@/i18n/locales/en/messenger.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import enSettings from "@/i18n/locales/en/settings.json"
import enSystem from "@/i18n/locales/en/system.json"
import { PageRouteSEO } from "../PageRouteSEO"

type RouteMatchStub = {
  routeId: string
  status: "pending" | "success" | "error" | "redirected" | "notFound"
  ssr?: boolean | "data-only"
}

const routerState = vi.hoisted(() => ({
  matches: [] as RouteMatchStub[],
}))

vi.mock("@tanstack/react-router", () => ({
  useRouterState: ({
    select,
  }: {
    select: (state: { matches: RouteMatchStub[] }) => string | undefined
  }) => select(routerState),
}))

const localeBundles: Record<string, Record<string, unknown>> = {
  auth: enAuth,
  settings: enSettings,
  system: enSystem,
  messenger: enMessenger,
  navigation: enNavigation,
}

const createLazyI18n = () => {
  const instance = createInstance()
  const backend: BackendModule = {
    type: "backend",
    init: () => undefined,
    read: (_language, namespace, callback) => {
      const resource = localeBundles[namespace]
      if (resource) {
        callback(null, resource)
        return
      }
      callback(new Error(`Missing namespace: ${namespace}`), null)
    },
  }
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      initAsync: false,
      ns: [],
      defaultNS: false,
      fallbackLng: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    })
  return instance
}

const getMetaTitle = () =>
  document.head.querySelector('meta[name="title"]')?.getAttribute("content")

describe("PageRouteSEO", () => {
  beforeEach(() => {
    routerState.matches = []
    document.title = ""
  })

  afterEach(() => {
    routerState.matches = []
    document.title = ""
  })

  it("selects the deepest successful mapped route when multiple mapped routes match", () => {
    routerState.matches = [
      { routeId: "/_public/login", status: "success" },
      { routeId: "/_auth/settings", status: "success" },
    ]
    const i18n = createLazyI18n()

    render(
      <I18nextProvider i18n={i18n}>
        <PageRouteSEO />
      </I18nextProvider>
    )

    expect(getMetaTitle()).toBe("Settings | University Ecosystem")
  })

  it("renders metadata for a pending route when ssr is data-only", () => {
    routerState.matches = [{ routeId: "/_auth/settings", status: "pending", ssr: "data-only" }]
    const i18n = createLazyI18n()

    render(
      <I18nextProvider i18n={i18n}>
        <PageRouteSEO />
      </I18nextProvider>
    )

    expect(getMetaTitle()).toBe("Settings | University Ecosystem")
  })

  it.each<RouteMatchStub>([
    { routeId: "/_auth/settings", status: "pending", ssr: false },
    { routeId: "/_auth/settings", status: "pending", ssr: true },
    { routeId: "/_auth/settings", status: "pending" },
    { routeId: "/_auth/settings", status: "error", ssr: "data-only" },
  ])("suppresses metadata for non-ready match %o", (match) => {
    routerState.matches = [match]
    const i18n = createLazyI18n()

    render(
      <I18nextProvider i18n={i18n}>
        <PageRouteSEO />
      </I18nextProvider>
    )

    expect(getMetaTitle()).toBeUndefined()
  })

  it.each([
    ["/_public/login", "Sign in | University Ecosystem"],
    ["/_auth/settings", "Settings | University Ecosystem"],
    ["/_auth/map", "Campus map | University Ecosystem"],
    ["/_auth/messenger", "Messages | University Ecosystem"],
  ])(
    "loads the required translation namespace lazily for %s and renders %s",
    (routeId, expectedTitle) => {
      routerState.matches = [{ routeId, status: "success" }]
      const i18n = createLazyI18n()

      render(
        <I18nextProvider i18n={i18n}>
          <PageRouteSEO />
        </I18nextProvider>
      )

      expect(getMetaTitle()).toBe(expectedTitle)
    }
  )
})
