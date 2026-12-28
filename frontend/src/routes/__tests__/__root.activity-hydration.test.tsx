import { act, waitFor } from "@testing-library/react"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  HeadContent,
  Outlet,
  RouterProvider,
  type AnyRoute,
} from "@tanstack/react-router"
import { hydrate as hydrateRouter } from "@tanstack/router-core/ssr/client"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { I18nextProvider } from "react-i18next"
import { lazy } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createI18nInstance } from "@/i18n/config"
import { SEO, SeoReadinessProvider } from "@/components/ui/SEO"
import enActivity from "@/i18n/locales/en/activity.json"
import ruActivity from "@/i18n/locales/ru/activity.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import ruNavigation from "@/i18n/locales/ru/navigation.json"
import { Route as ActivityFileRoute } from "../_auth/activity"
import { ActivityRootSeoFallback, Route as ProductionRootRoute } from "../__root"

vi.mock("@/features/activity", () => ({
  ActivityFeature: () => <div data-testid="activity-feature">Activity feature</div>,
}))

function createActivityRouter(
  isServer: boolean,
  language: "en" | "ru",
  i18n: ReturnType<typeof createI18nInstance>,
  failActivity = false,
  initialPath = "/activity",
  activityComponent = ActivityFileRoute.options.component
) {
  const DocumentShell = ({ children }: { children: React.ReactNode }) => (
    <I18nextProvider i18n={i18n}>
      <SeoReadinessProvider>
        <html lang={language}>
          <head>
            <HeadContent />
            <ActivityRootSeoFallback />
          </head>
          <body>
            <div id="root">{children}</div>
          </body>
        </html>
      </SeoReadinessProvider>
    </I18nextProvider>
  )

  const rootRoute = createRootRoute({
    head: (options) => {
      const productionHead = ProductionRootRoute.options.head
      if (!productionHead) throw new Error("Production root head metadata is missing")
      return productionHead(options as never)
    },
    component: () => <Outlet />,
    shellComponent: DocumentShell,
  })
  const authRoute = createRoute({
    getParentRoute: () => rootRoute as never,
    id: "_auth",
    component: () => <Outlet />,
  })
  const activityRoute = createRoute({
    getParentRoute: () => authRoute as never,
    path: "/activity",
    ssr: ActivityFileRoute.options.ssr,
    loader: failActivity
      ? async () => {
          throw new Error("Activity loader failed")
        }
      : undefined,
    errorComponent: () => <div data-testid="activity-error">Activity unavailable</div>,
    component: activityComponent,
  })
  const publicRoute = createRoute({
    getParentRoute: () => rootRoute as never,
    path: "/public",
    component: () => <div data-testid="public-page">Public page</div>,
  })
  const dashboardRoute = createRoute({
    getParentRoute: () => authRoute as never,
    path: "/dashboard",
    component: () => (
      <SEO title="Dashboard" description="Your dashboard keeps university work together" />
    ),
  })
  const routeTree = rootRoute.addChildren([
    authRoute.addChildren([
      activityRoute as unknown as AnyRoute,
      dashboardRoute as unknown as AnyRoute,
    ]) as unknown as AnyRoute,
    publicRoute as unknown as AnyRoute,
  ])

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    isServer,
  })

  return router
}

function metaValue(selector: string): string | null {
  return document.head.querySelector<HTMLMetaElement>(selector)?.content ?? null
}

function expectRootFallbackMetadata(head: HTMLHeadElement, language: "en" | "ru" = "en"): void {
  const catalog = language === "en" ? enNavigation : ruNavigation
  const values = [
    ['meta[name="description"]', catalog.brandDescription],
    ['meta[property="og:type"]', "website"],
    ['meta[property="og:title"]', catalog.brandName],
    ['meta[property="og:description"]', catalog.socialDescription],
    ['meta[property="og:image"]', "/icon-512.png"],
    ['meta[name="twitter:card"]', "summary_large_image"],
    ['meta[name="twitter:title"]', catalog.brandName],
    ['meta[name="twitter:description"]', catalog.socialDescription],
    ['meta[name="twitter:image"]', "/icon-512.png"],
  ] as const

  expect(Array.from(head.querySelectorAll("title"), (title) => title.textContent)).toEqual([
    catalog.brandName,
  ])
  expect(head.querySelectorAll('meta[name="title"]')).toHaveLength(0)
  for (const [selector, content] of values) {
    const tags = head.querySelectorAll<HTMLMetaElement>(selector)
    expect(tags).toHaveLength(1)
    expect(tags[0]?.content).toBe(content)
  }
}

function expectDashboardDescriptionMetadata(head: ParentNode): void {
  for (const selector of [
    'meta[name="description"]',
    'meta[property="og:description"]',
    'meta[name="twitter:description"]',
  ]) {
    const tags = head.querySelectorAll<HTMLMetaElement>(selector)
    expect(tags).toHaveLength(1)
    expect(tags[0]?.content).toBe("Your dashboard keeps university work together")
  }
}

describe("Activity data-only SEO document hydration", () => {
  let mountedRoot: Root | undefined
  let serverI18n: ReturnType<typeof createI18nInstance> | undefined
  let previousSsr: boolean | undefined
  let previousHtmlLang: string
  let previousBootstrap: typeof window.$_TSR
  let previousSelectedLanguage: "en" | "ru" | undefined
  let serverRouter: ReturnType<typeof createActivityRouter> | undefined
  let clientRouter: ReturnType<typeof createActivityRouter> | undefined

  beforeEach(() => {
    previousBootstrap = window.$_TSR
    previousSsr = import.meta.env.SSR
    previousHtmlLang = document.documentElement.lang
    previousSelectedLanguage = window.__UE_SELECTED_LANG__
    serverRouter = undefined
    clientRouter = undefined
    mountedRoot = undefined
    serverI18n = undefined
  })

  afterEach(async () => {
    if (mountedRoot) {
      await act(async () => mountedRoot?.unmount())
      mountedRoot = undefined
    }
    if (previousBootstrap === undefined) Reflect.deleteProperty(window, "$_TSR")
    else window.$_TSR = previousBootstrap
    serverRouter?.history.destroy()
    clientRouter?.history.destroy()
    serverRouter = undefined
    clientRouter = undefined
    serverI18n = undefined
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    if (typeof previousSsr === "boolean") {
      import.meta.env.SSR = previousSsr
      document.documentElement.lang = previousHtmlLang
      if (previousSelectedLanguage === undefined) {
        Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
      } else {
        window.__UE_SELECTED_LANG__ = previousSelectedLanguage
      }
    }
  })

  it.each(["en", "ru"] as const)(
    "replaces the server root fallback with one %s Activity metadata set after real hydration",
    async (language) => {
      const activityCatalog = language === "en" ? enActivity : ruActivity
      const siteName = language === "en" ? "GUU Ecosystem" : "Экосистема ГУУ"
      const expectedTitle = `${activityCatalog.title} | ${siteName}`
      serverI18n = createI18nInstance(language)
      vi.stubGlobal("__ssrLangGetter__", () => language)
      vi.stubGlobal("__ssrI18nGetter__", () => serverI18n)
      window.__UE_SELECTED_LANG__ = language

      import.meta.env.SSR = true
      serverRouter = createActivityRouter(true, language, serverI18n)
      serverRouter.ssr = { manifest: undefined }
      await serverRouter.load()
      const serverMarkup = renderToString(<RouterProvider router={serverRouter as never} />)
      const serverDocument = new DOMParser().parseFromString(serverMarkup, "text/html")

      expect(ActivityFileRoute.options.ssr).toBe("data-only")
      expect(serverRouter.state.matches.at(-1)?.ssr).toBe("data-only")
      expectRootFallbackMetadata(serverDocument.head, language)
      expect(serverDocument.querySelector('[data-testid="activity-feature"]')).toBeNull()

      document.open()
      document.write(`<!doctype html>${serverMarkup}`)
      document.close()

      import.meta.env.SSR = false
      // A fresh lazy page that resolves only when released keeps the hydrated
      // root-fallback state observable. The production lazy component may already
      // be resolved in a reused worker (Stryker), which rendered the page inside
      // act() and replaced the fallback before it could be asserted.
      let releaseActivityPage!: () => void
      const activityPageReleased = new Promise<void>((resolve) => {
        releaseActivityPage = resolve
      })
      const ControlledActivityPage = lazy(async () => {
        await activityPageReleased
        return import("@/pages/Activity")
      })
      clientRouter = createActivityRouter(
        false,
        language,
        serverI18n,
        false,
        "/activity",
        ControlledActivityPage
      )
      // Transport the server matches through TanStack's actual hydrate path.
      // Calling clientRouter.load() here would resolve Activity too early and
      // miss its pending data-only first render and React's head ownership.
      window.$_TSR = {
        router: {
          manifest: undefined,
          matches: serverRouter.state.matches.map((match) => ({
            i: match.id.replaceAll("/", "#"),
            u: match.updatedAt,
            s: match.status,
            ssr: match.ssr,
            l: match.loaderData,
          })),
        },
        buffer: [],
        h: () => {},
        e: () => {},
        c: () => {},
        p: (script) => script(),
      }
      await hydrateRouter(clientRouter)
      expect(clientRouter.state.matches.at(-1)?.status).toBe("pending")
      const recoverableErrors: unknown[] = []
      await act(async () => {
        mountedRoot = hydrateRoot(document, <RouterProvider router={clientRouter as never} />, {
          onRecoverableError: (error) => recoverableErrors.push(error),
        })
      })
      expect(recoverableErrors).toEqual([])
      expectRootFallbackMetadata(document.head, language)

      await act(async () => {
        releaseActivityPage()
        await activityPageReleased
      })
      await waitFor(() =>
        expect(document.querySelector('[data-testid="activity-feature"]')).toBeInTheDocument()
      )
      expect(recoverableErrors).toEqual([])
      expect(document.title).toBe(expectedTitle)
      expect(
        Array.from(document.head.querySelectorAll("title"), (title) => title.textContent)
      ).toEqual([expectedTitle])
      expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
      expect(document.head.querySelectorAll('meta[property="og:title"]')).toHaveLength(1)
      expect(document.head.querySelectorAll('meta[property="og:description"]')).toHaveLength(1)
      expect(document.head.querySelectorAll('meta[name="twitter:title"]')).toHaveLength(1)
      expect(document.head.querySelectorAll('meta[name="twitter:description"]')).toHaveLength(1)
      expect(metaValue('meta[name="description"]')).toBe(activityCatalog.pageDescription)
      expect(metaValue('meta[property="og:title"]')).toBe(expectedTitle)
      expect(metaValue('meta[property="og:description"]')).toBe(activityCatalog.pageDescription)
      expect(metaValue('meta[name="twitter:title"]')).toBe(expectedTitle)
      expect(metaValue('meta[name="twitter:description"]')).toBe(activityCatalog.pageDescription)

      await act(async () => {
        await clientRouter?.navigate({ to: "/public" as never })
      })
      expect(recoverableErrors).toEqual([])
      expect(document.querySelector('[data-testid="public-page"]')).toBeInTheDocument()
      expectRootFallbackMetadata(document.head, language)

      await act(async () => {
        await clientRouter?.navigate({ to: "/activity" as never })
      })
      expect(document.querySelector('[data-testid="activity-feature"]')).toBeInTheDocument()
      expect(recoverableErrors).toEqual([])
      expect(document.title).toBe(expectedTitle)
      expect(document.head.querySelectorAll("title")).toHaveLength(1)
      expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
      expect(metaValue('meta[property="og:title"]')).toBe(expectedTitle)
    }
  )

  it("keeps root metadata while a lazy Activity route follows an SEO page in SPA navigation", async () => {
    const language = "en"
    const i18n = createI18nInstance(language)
    serverI18n = i18n
    vi.stubGlobal("__ssrLangGetter__", () => language)
    vi.stubGlobal("__ssrI18nGetter__", () => i18n)
    window.__UE_SELECTED_LANG__ = language

    let releaseActivityImport!: () => void
    let activityImportLoaded!: () => void
    const activityImportGate = new Promise<void>((resolve) => {
      releaseActivityImport = resolve
    })
    const activityImportFinished = new Promise<void>((resolve) => {
      activityImportLoaded = resolve
    })
    const DeferredActivity = lazy(async () => {
      await activityImportGate
      const pageModule = await import("@/pages/Activity")
      activityImportLoaded()
      return pageModule
    })

    import.meta.env.SSR = true
    serverRouter = createActivityRouter(
      false,
      language,
      i18n,
      false,
      "/dashboard",
      DeferredActivity
    )
    await serverRouter.load()
    const serverMarkup = renderToString(<RouterProvider router={serverRouter as never} />)
    const serverDocument = new DOMParser().parseFromString(serverMarkup, "text/html")
    expect(serverDocument.title).toBe("Dashboard | GUU Ecosystem")
    expect(serverDocument.head.querySelectorAll("title")).toHaveLength(1)
    expectDashboardDescriptionMetadata(serverDocument.head)

    document.open()
    document.write(`<!doctype html>${serverMarkup}`)
    document.close()

    import.meta.env.SSR = false
    clientRouter = createActivityRouter(
      false,
      language,
      i18n,
      false,
      "/dashboard",
      DeferredActivity
    )
    await clientRouter.load()
    await act(async () => {
      mountedRoot = hydrateRoot(document, <RouterProvider router={clientRouter as never} />)
    })
    expect(document.title).toBe("Dashboard | GUU Ecosystem")
    expect(document.head.querySelectorAll("title")).toHaveLength(1)
    expectDashboardDescriptionMetadata(document.head)

    await act(async () => {
      await clientRouter?.navigate({ to: "/activity" as never })
    })
    expect(clientRouter.state.matches.at(-1)?.status).toBe("success")
    expect(document.title).toBe("GUU Ecosystem")
    expect(document.head.querySelectorAll("title")).toHaveLength(1)
    expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
    expect(metaValue('meta[property="og:title"]')).toBe("GUU Ecosystem")

    await act(async () => {
      await clientRouter?.navigate({ to: "/dashboard" as never })
    })
    expect(document.title).toBe("Dashboard | GUU Ecosystem")
    expect(document.head.querySelectorAll("title")).toHaveLength(1)
    expect(metaValue('meta[property="og:title"]')).toBe("Dashboard | GUU Ecosystem")
    expectDashboardDescriptionMetadata(document.head)

    await act(async () => {
      releaseActivityImport()
      await activityImportFinished
    })
    expect(document.querySelector('[data-testid="activity-feature"]')).toBeNull()
    expect(document.title).toBe("Dashboard | GUU Ecosystem")
    expect(document.head.querySelectorAll("title")).toHaveLength(1)
    expectDashboardDescriptionMetadata(document.head)

    await act(async () => {
      await clientRouter?.navigate({ to: "/activity" as never })
    })
    await waitFor(() =>
      expect(document.querySelector('[data-testid="activity-feature"]')).toBeInTheDocument()
    )
    expect(document.title).toBe("Activity | GUU Ecosystem")
    expect(document.head.querySelectorAll("title")).toHaveLength(1)
    expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
    expect(metaValue('meta[property="og:title"]')).toBe("Activity | GUU Ecosystem")

    await act(async () => {
      await clientRouter?.navigate({ to: "/dashboard" as never })
    })
    expect(document.title).toBe("Dashboard | GUU Ecosystem")
    expect(document.head.querySelectorAll("title")).toHaveLength(1)
    expect(metaValue('meta[property="og:title"]')).toBe("Dashboard | GUU Ecosystem")
    expectDashboardDescriptionMetadata(document.head)
  })

  it("keeps the localized root metadata when the Activity route fails", async () => {
    const language = "en"
    serverI18n = createI18nInstance(language)
    vi.stubGlobal("__ssrLangGetter__", () => language)
    vi.stubGlobal("__ssrI18nGetter__", () => serverI18n)
    window.__UE_SELECTED_LANG__ = language
    import.meta.env.SSR = true

    serverRouter = createActivityRouter(false, language, serverI18n, true)
    await serverRouter.load()
    const markup = renderToString(<RouterProvider router={serverRouter as never} />)
    const serverDocument = new DOMParser().parseFromString(markup, "text/html")

    expect(serverRouter.state.matches.at(-1)?.status).toBe("error")
    expect(serverDocument.querySelector('[data-testid="activity-feature"]')).toBeNull()
    expectRootFallbackMetadata(serverDocument.head)
  })
})
