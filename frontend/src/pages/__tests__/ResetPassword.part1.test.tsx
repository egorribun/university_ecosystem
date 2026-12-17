// Behavioral mutation tests for ResetPassword.tsx (part 1/2).
import { Activity, StrictMode, useEffect } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClientProvider } from "@tanstack/react-query"
import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type AnyRouter,
} from "@tanstack/react-router"
import { AxiosHeaders } from "axios"
import { LazyMotion, domAnimation } from "framer-motion"
import i18next from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import authEn from "@/i18n/locales/en/auth.json"
import commonEn from "@/i18n/locales/en/common.json"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { server } from "@/tests/mocks/server"
import ResetPassword from "../ResetPassword"

const ACCEPTED_PASSWORD = ["Example", "Pass", "1!"].join("-")
const RESET_TOKEN_TTL_MS = 45 * 60 * 1000
const matchText = (text: string) => (content: string) => content.startsWith(text)

const passwordAnalysis = vi.hoisted(() => ({
  reportLocale: false,
}))

vi.mock("@zxcvbn-ts/core", () => ({
  ZxcvbnFactory: class {
    private readonly locale: string
    constructor(options: { translations: { locale: string } }) {
      this.locale = options.translations.locale
    }

    check() {
      return {
        score: 3,
        feedback: {
          warning: passwordAnalysis.reportLocale ? `locale:${this.locale}` : "",
          suggestions: [],
        },
      }
    }
  },
}))
vi.mock("@zxcvbn-ts/language-common", () => ({ adjacencyGraphs: {}, dictionary: {} }))
vi.mock("@zxcvbn-ts/language-en", () => ({ dictionary: {}, translations: { locale: "en" } }))
vi.mock("@zxcvbn-ts/language-ru", () => ({ dictionary: {}, translations: { locale: "ru" } }))

type ResetTestRouter = ReturnType<typeof createRouter>
type ResetNavigateOptions = Parameters<ResetTestRouter["navigate"]>[0]
type BeforeRender = (router: Pick<ResetTestRouter, "navigate" | "history">) => void

const passwordField = (scope?: HTMLElement) =>
  scope
    ? within(scope).getByLabelText(matchText("Password"))
    : screen.getByLabelText(matchText("Password"))
const confirmField = (scope?: HTMLElement) =>
  scope
    ? within(scope).getByLabelText(matchText("Confirm password"))
    : screen.getByLabelText(matchText("Confirm password"))
const submitButton = (scope?: HTMLElement) =>
  scope
    ? within(scope).getByRole("button", { name: "Save password" })
    : screen.getByRole("button", { name: "Save password" })

function mockBreachRange() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response("", { status: 200 }))
}

function mockReducedMotion() {
  return vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query === "(prefers-reduced-motion: reduce)",
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
}

function readStateRecord(state: unknown): Record<string, unknown> {
  if (typeof state !== "object" || state === null) return {}
  return { ...state }
}

function readEntryKey(state: unknown): string {
  const record = readStateRecord(state)
  if (typeof record.__TSR_key === "string" && record.__TSR_key) return record.__TSR_key
  if (typeof record.key === "string" && record.key) return record.key
  return ""
}

function invokeStateUpdater(
  options: unknown,
  previousState: Record<string, unknown>
): Record<string, unknown> {
  if (
    typeof options !== "object" ||
    options === null ||
    !("state" in options) ||
    typeof options.state !== "function"
  ) {
    throw new Error("Expected navigation options with a state updater function")
  }
  const result: unknown = Reflect.apply(options.state, undefined, [previousState])
  if (typeof result !== "object" || result === null) {
    throw new Error("Expected state updater to return an object")
  }
  return { ...result }
}

function trackHistorySubscribers(history: AnyRouter["history"]) {
  const originalSubscribe = history.subscribe.bind(history)
  let activeCount = 0
  vi.spyOn(history, "subscribe").mockImplementation((listener) => {
    activeCount += 1
    const unsubscribe = originalSubscribe(listener)
    let removed = false
    return () => {
      if (!removed) {
        removed = true
        activeCount -= 1
      }
      unsubscribe()
    }
  })
  return {
    getActiveCount: () => activeCount,
  }
}

function createDeferred() {
  let resolve!: () => void
  let settled = false
  const promise = new Promise<void>((res) => {
    resolve = () => {
      settled = true
      res()
    }
  })
  return {
    promise,
    resolve,
    isSettled: () => settled,
  }
}

async function createIsolatedI18n() {
  const instance = i18next.createInstance()
  await instance.use(initReactI18next).init({
    lng: "en",
    fallbackLng: "en",
    ns: ["auth", "common"],
    defaultNS: "common",
    interpolation: { escapeValue: false },
    initAsync: false,
    resources: {
      en: {
        auth: authEn,
        common: commonEn,
      },
    },
  })
  return instance
}

function createStandardResetRouteTree(Component: () => React.JSX.Element = ResetPassword) {
  const rootRoute = createRootRoute({ component: Outlet })
  const previousRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/previous",
    component: () => <div>previous page</div>,
  })
  const resetRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/reset",
    component: Component,
  })
  const otherResetRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/other-reset",
    component: Component,
  })
  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    component: () => <div>login page</div>,
  })
  return rootRoute.addChildren([previousRoute, resetRoute, otherResetRoute, loginRoute])
}

function renderRouterTree<TRouter extends AnyRouter>(
  router: TRouter,
  options: { strictMode?: boolean; sibling?: React.JSX.Element } = {}
) {
  const queryClient = createTestQueryClient()
  const content = (
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <LazyMotion features={domAnimation}>
          <AppShellProvider>
            <RouterProvider router={router} />
            {options.sibling}
          </AppShellProvider>
        </LazyMotion>
      </LanguageProvider>
    </QueryClientProvider>
  )
  const result = render(options.strictMode ? <StrictMode>{content}</StrictMode> : content)
  return { ...result, queryClient }
}

async function mountMemoryResetRoute(
  initialPath: string,
  options: {
    beforeRender?: BeforeRender
    strictMode?: boolean
    Component?: () => React.JSX.Element
  } = {}
) {
  const router = createRouter({
    routeTree: createStandardResetRouteTree(options.Component),
    history: createMemoryHistory({ initialEntries: ["/previous", initialPath] }),
  })
  await router.load()
  options.beforeRender?.(router)
  await router.load()
  const rendered = renderRouterTree(router, { strictMode: options.strictMode })
  return { router, ...rendered }
}

async function mountBrowserResetRoute(
  initialUrl: string,
  options: {
    initialState?: Record<string, unknown> | null
    beforeRender?: BeforeRender
    strictMode?: boolean
    sibling?: React.JSX.Element
  } = {}
) {
  const originalState: unknown = window.history.state
  const originalHref = `${window.location.pathname}${window.location.search}${window.location.hash}`
  window.history.replaceState(options.initialState ?? null, "", initialUrl)
  const history = createBrowserHistory()
  const router = createRouter({
    routeTree: createStandardResetRouteTree(),
    history,
  })
  await router.load()
  options.beforeRender?.(router)
  await router.load()
  const rendered = renderRouterTree(router, {
    strictMode: options.strictMode,
    sibling: options.sibling,
  })
  const restoreBrowserHistory = () => {
    cleanup()
    rendered.queryClient.clear()
    history.destroy()
    window.history.replaceState(originalState, "", originalHref)
  }
  return { router, history, restoreBrowserHistory, ...rendered }
}

async function submitPasswordsWithUser(
  user: ReturnType<typeof userEvent.setup>,
  scope?: HTMLElement
) {
  await user.type(passwordField(scope), ACCEPTED_PASSWORD)
  await user.type(confirmField(scope), ACCEPTED_PASSWORD)
  await user.click(submitButton(scope))
}

function submitPasswordsSynchronously() {
  fireEvent.change(passwordField(), { target: { value: ACCEPTED_PASSWORD } })
  fireEvent.change(confirmField(), { target: { value: ACCEPTED_PASSWORD } })
  fireEvent.click(submitButton())
}

describe("ResetPassword part 1 behavior", () => {
  beforeEach(() => {
    window.localStorage.setItem("ue:language", "en")
    passwordAnalysis.reportLocale = false
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    server.resetHandlers()
    vi.restoreAllMocks()
  })

  it("clears the pruning timer and leaves no timer armed when the last cached legacy token is consumed", async () => {
    vi.useFakeTimers({
      now: 1_800_000_000_000,
      toFake: ["setTimeout", "clearTimeout", "Date"],
    })
    mockReducedMotion()
    mockBreachRange()
    const payloads: unknown[] = []
    vi.spyOn(api, "post").mockImplementation(async (_url, body) => {
      payloads.push(body)
      return {
        data: { ok: true },
        status: 200,
        statusText: "OK",
        headers: {},
        config: { headers: new AxiosHeaders() },
      }
    })

    const migrations: Promise<unknown>[] = []
    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset?token=example-prune-clear-token",
      {
        beforeRender: (candidate) => {
          const realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            const pending = realNavigate(options)
            migrations.push(pending)
            return pending
          })
        },
      }
    )
    try {
      expect(migrations).toHaveLength(1)
      await act(async () => {
        await Promise.all(migrations.splice(0))
      })
      expect(router.state.location.search).not.toHaveProperty("token")
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2)

      await act(async () => {
        submitPasswordsSynchronously()
        vi.advanceTimersByTime(350)
      })

      expect(screen.getByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([
        { token: "example-prune-clear-token", password: ACCEPTED_PASSWORD },
      ])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("refreshes an existing history entry to newest position in the 64-entry legacy token cache", async () => {
    vi.useFakeTimers({
      now: 1_800_000_000_000,
      toFake: ["setTimeout", "clearTimeout", "Date"],
    })
    mockReducedMotion()
    mockBreachRange()
    const payloads: unknown[] = []
    vi.spyOn(api, "post").mockImplementation(async (_url, body) => {
      payloads.push(body)
      return {
        data: { ok: true },
        status: 200,
        statusText: "OK",
        headers: {},
        config: { headers: new AxiosHeaders() },
      }
    })

    let interceptRefresh = false
    let refreshOptions: unknown
    const refreshDeferred = createDeferred()
    const migrations: Promise<unknown>[] = []
    let realNavigate: ResetTestRouter["navigate"] | undefined

    const mounted = await mountBrowserResetRoute("/reset?token=example-lru-0", {
      beforeRender: (candidate) => {
        realNavigate = candidate.navigate.bind(candidate)
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          if (interceptRefresh) {
            interceptRefresh = false
            refreshOptions = options
            return refreshDeferred.promise
          }
          const pending = realNavigate!(options)
          migrations.push(pending)
          return pending
        })
      },
    })

    const settleMigrations = async () => {
      expect(migrations.length).toBeGreaterThan(0)
      await act(async () => {
        await Promise.all(migrations.splice(0))
      })
    }

    try {
      await settleMigrations()
      expect(mounted.router.state.location.search).not.toHaveProperty("token")
      const oldestKey = readEntryKey(mounted.router.history.location.state)
      expect(oldestKey).not.toBe("")

      for (let index = 1; index < 64; index += 1) {
        await act(async () => {
          mounted.router.history.push(`/reset?token=example-lru-${index}`, {})
        })
        await settleMigrations()
        expect(mounted.router.state.location.search).not.toHaveProperty("token")
      }

      interceptRefresh = true
      await act(async () => {
        mounted.router.history.push("/reset?token=example-lru-refreshed", {})
      })
      expect(refreshOptions).toBeDefined()

      const refreshSourceState = readStateRecord(mounted.router.history.location.state)
      const replacementState = {
        ...invokeStateUpdater(refreshOptions, refreshSourceState),
        key: oldestKey,
        __TSR_key: oldestKey,
      }
      await act(async () => {
        window.history.replaceState(replacementState, "", "/reset")
      })
      expect(mounted.router.state.location.search).not.toHaveProperty("token")
      await act(async () => {
        refreshDeferred.resolve()
        await refreshDeferred.promise
      })

      await act(async () => {
        mounted.router.history.push("/reset?token=example-lru-65", {})
      })
      await settleMigrations()
      expect(mounted.router.state.location.search).not.toHaveProperty("token")

      const refreshedEntryState = {
        key: oldestKey,
        __TSR_key: oldestKey,
        __TSR_index: refreshSourceState.__TSR_index,
      }
      await act(async () => {
        window.history.replaceState(refreshedEntryState, "", "/reset")
      })
      expect(readEntryKey(mounted.router.state.location.state)).toBe(oldestKey)
      expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()

      await act(async () => {
        submitPasswordsSynchronously()
        vi.advanceTimersByTime(350)
      })
      expect(screen.getByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([{ token: "example-lru-refreshed", password: ACCEPTED_PASSWORD }])
    } finally {
      if (!refreshDeferred.isSettled()) {
        refreshDeferred.resolve()
        await refreshDeferred.promise
      }
      mounted.restoreBrowserHistory()
      act(() => {
        vi.advanceTimersByTime(RESET_TOKEN_TTL_MS + 1000)
      })
    }
  })

  it("notifies another mounted ResetPassword view when a shared history entry token is cached and forgotten", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const observerRouter = createRouter({
      routeTree: createStandardResetRouteTree(),
      history: createMemoryHistory({ initialEntries: ["/reset"] }),
    })
    await observerRouter.load()
    const sharedKey = readEntryKey(observerRouter.history.location.state)
    expect(sharedKey).not.toBe("")

    const originalState: unknown = window.history.state
    const originalHref = `${window.location.pathname}${window.location.search}${window.location.hash}`
    window.history.replaceState(null, "", "/reset?token=example-shared-token")
    const browserHistory = createBrowserHistory()
    const migratorRouter = createRouter({
      routeTree: createStandardResetRouteTree(),
      history: browserHistory,
    })
    await migratorRouter.load()

    const migrationDeferred = createDeferred()
    let migrationOptions: unknown
    vi.spyOn(migratorRouter, "navigate").mockImplementation((options) => {
      migrationOptions = options
      return migrationDeferred.promise
    })
    await migratorRouter.load()

    const queryClient = createTestQueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <LanguageProvider>
          <LazyMotion features={domAnimation}>
            <AppShellProvider>
              <div data-testid="observer">
                <RouterProvider router={observerRouter} />
              </div>
              <div data-testid="migrator">
                <RouterProvider router={migratorRouter} />
              </div>
            </AppShellProvider>
          </LazyMotion>
        </LanguageProvider>
      </QueryClientProvider>
    )

    try {
      const observer = screen.getByTestId("observer")
      const migrator = screen.getByTestId("migrator")
      expect(await within(observer).findByText("The reset link is invalid.")).toBeInTheDocument()
      await waitFor(() => expect(migrationOptions).toBeDefined())

      const sourceState = readStateRecord(migratorRouter.history.location.state)
      const replacementState = {
        ...invokeStateUpdater(migrationOptions, sourceState),
        key: sharedKey,
        __TSR_key: sharedKey,
      }
      act(() => {
        window.history.replaceState(replacementState, "", "/reset")
      })
      await waitFor(() => expect(migratorRouter.state.location.search).not.toHaveProperty("token"))

      await act(async () => {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      })

      await waitFor(() =>
        expect(within(observer).queryByText("The reset link is invalid.")).not.toBeInTheDocument()
      )

      const user = userEvent.setup()
      const migratorPassword = migrator.querySelector<HTMLInputElement>('input[name="password"]')
      const migratorConfirm = migrator.querySelector<HTMLInputElement>(
        'input[name="confirmPassword"]'
      )
      if (!migratorPassword || !migratorConfirm) {
        throw new Error("Expected password inputs inside migrator view")
      }
      await user.type(migratorPassword, ACCEPTED_PASSWORD)
      await user.type(migratorConfirm, ACCEPTED_PASSWORD)
      await user.click(submitButton(migrator))
      expect(await within(migrator).findByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([{ token: "example-shared-token", password: ACCEPTED_PASSWORD }])

      expect(await within(observer).findByText("The reset link is invalid.")).toBeInTheDocument()
    } finally {
      cleanup()
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
      queryClient.clear()
      observerRouter.history.destroy()
      browserHistory.destroy()
      window.history.replaceState(originalState, "", originalHref)
    }
  })

  it("scrubs a leading question-marked legacy-token fragment entry and submits its token", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset#?legacy-token=example-qmark-token&tab=security"
    )
    try {
      await waitFor(() => expect(router.state.location.hash).toBe("tab=security"))
      expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(await screen.findByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([{ token: "example-qmark-token", password: ACCEPTED_PASSWORD }])
    } finally {
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("falls back to i18n.language for password strength analysis when resolvedLanguage is undefined", async () => {
    vi.useFakeTimers({
      now: 1_800_000_000_000,
      toFake: ["setTimeout", "clearTimeout", "Date"],
    })
    passwordAnalysis.reportLocale = true
    mockBreachRange()
    const customI18n = await createIsolatedI18n()
    customI18n.resolvedLanguage = undefined

    const { router, queryClient } = await mountMemoryResetRoute("/reset#token=example-lang-token", {
      Component: () => (
        <I18nextProvider i18n={customI18n}>
          <ResetPassword />
        </I18nextProvider>
      ),
    })

    try {
      fireEvent.change(passwordField(), { target: { value: ACCEPTED_PASSWORD } })
      await act(async () => {
        vi.advanceTimersByTime(350)
      })

      expect(screen.getByText("locale:en")).toBeInTheDocument()
      expect(screen.queryByText("locale:ru")).not.toBeInTheDocument()
    } finally {
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("ignores route token params on a different route path", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const rootRoute = createRootRoute({ component: Outlet })
    const wrongRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/other-reset/$token",
      component: ResetPassword,
    })
    const cleanRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/reset-password",
      component: ResetPassword,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([wrongRoute, cleanRoute]),
      history: createMemoryHistory({ initialEntries: ["/other-reset/example-wrong-route-token"] }),
    })
    await router.load()
    const { queryClient } = renderRouterTree(router)

    try {
      const [, params, matched] = router.getMatchedRoutes(router.state.location.pathname)
      expect(matched?.fullPath).toBe("/other-reset/$token")
      expect(params.token).toBe("example-wrong-route-token")
      expect(params["**"]).toBeUndefined()

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      expect(router.state.location.pathname).toBe("/other-reset/example-wrong-route-token")

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(screen.getByText("The reset link is invalid.")).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("ignores a route token when extra trailing path segments produce a fuzzy splat match", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const rootRoute = createRootRoute({
      component: Outlet,
      notFoundComponent: ResetPassword,
    })
    const baseRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/reset-password",
      component: Outlet,
    })
    const tokenRoute = createRoute({
      getParentRoute: () => baseRoute,
      path: "$token",
      component: ResetPassword,
      notFoundComponent: ResetPassword,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([baseRoute.addChildren([tokenRoute])]),
      history: createMemoryHistory({
        initialEntries: ["/reset-password/example-splat-token/extra-segment"],
      }),
    })
    await router.load()
    const { queryClient } = renderRouterTree(router)

    try {
      const [, params, matched] = router.getMatchedRoutes(router.state.location.pathname)
      expect(matched?.fullPath).toBe("/reset-password/$token")
      expect(params.token).toBe("example-splat-token")
      expect(params["**"]).toBe("extra-segment")

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      expect(router.state.location.pathname).toBe(
        "/reset-password/example-splat-token/extra-segment"
      )

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(screen.getByText("The reset link is invalid.")).toBeInTheDocument()
      expect(payloads).toEqual([])
    } finally {
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("ignores a second history replacement before navigation settles after the first target was observed", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const migrationDeferred = createDeferred()
    let migrationOptions: unknown
    const mounted = await mountBrowserResetRoute("/reset?token=example-double-replace", {
      beforeRender: (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          migrationOptions = options
          return migrationDeferred.promise
        })
      },
    })

    try {
      await waitFor(() => expect(migrationOptions).toBeDefined())
      const sourceState = readStateRecord(mounted.router.history.location.state)
      const baseReplacement = invokeStateUpdater(migrationOptions, sourceState)

      act(() => {
        window.history.replaceState(
          { ...baseReplacement, key: "target-key-first", __TSR_key: "target-key-first" },
          "",
          "/reset"
        )
      })
      await waitFor(() => expect(mounted.router.state.location.search).not.toHaveProperty("token"))

      act(() => {
        window.history.replaceState(
          { ...baseReplacement, key: "target-key-second", __TSR_key: "target-key-second" },
          "",
          "/reset"
        )
      })
      await waitFor(() =>
        expect(readEntryKey(mounted.router.state.location.state)).toBe("target-key-second")
      )

      await act(async () => {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      })

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(payloads).toEqual([])
    } finally {
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
      mounted.restoreBrowserHistory()
    }
  })

  it("restarts legacy migration when returning to the source entry after navigating away before replacement", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const firstMigration = createDeferred()
    let navigateCalls = 0
    let realNavigate: ResetTestRouter["navigate"] | undefined

    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset?token=example-restart-token",
      {
        beforeRender: (candidate) => {
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            navigateCalls += 1
            if (navigateCalls === 1) return firstMigration.promise
            return realNavigate!(options)
          })
        },
      }
    )

    try {
      await waitFor(() => expect(navigateCalls).toBe(1))
      expect(router.state.location.search).toHaveProperty("token", "example-restart-token")

      await act(async () => {
        router.history.push("/reset", {})
      })
      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()

      await act(async () => {
        router.history.back()
      })
      await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
      expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(await screen.findByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([{ token: "example-restart-token", password: ACCEPTED_PASSWORD }])
    } finally {
      if (!firstMigration.isSettled()) {
        firstMigration.resolve()
        await firstMigration.promise
      }
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("unsubscribes its history listener when an in-flight migration is invalidated by a tokenless entry", async () => {
    const firstMigration = createDeferred()
    let tracker: ReturnType<typeof trackHistorySubscribers> | undefined
    let navigateStarted = false

    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset?token=example-unsub-invalidated",
      {
        beforeRender: (candidate) => {
          tracker = trackHistorySubscribers(candidate.history)
          vi.spyOn(candidate, "navigate").mockImplementation(() => {
            navigateStarted = true
            return firstMigration.promise
          })
        },
      }
    )

    try {
      await waitFor(() => expect(navigateStarted).toBe(true))
      const peakSubscribers = tracker!.getActiveCount()
      expect(peakSubscribers).toBeGreaterThanOrEqual(1)

      await act(async () => {
        router.history.push("/reset", {})
      })
      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      expect(tracker!.getActiveCount()).toBe(peakSubscribers - 1)
    } finally {
      if (!firstMigration.isSettled()) {
        firstMigration.resolve()
        await firstMigration.promise
      }
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("unsubscribes an older in-flight migration listener when superseded by a newer legacy token entry", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const olderMigration = createDeferred()
    let tracker: ReturnType<typeof trackHistorySubscribers> | undefined
    let navigateCalls = 0
    let realNavigate: ResetTestRouter["navigate"] | undefined

    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset?token=example-supersede-1",
      {
        beforeRender: (candidate) => {
          tracker = trackHistorySubscribers(candidate.history)
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            navigateCalls += 1
            if (navigateCalls === 1) return olderMigration.promise
            return realNavigate!(options)
          })
        },
      }
    )

    try {
      await waitFor(() => expect(navigateCalls).toBe(1))
      const peakSubscribers = tracker!.getActiveCount()

      await act(async () => {
        router.history.push("/reset?token=example-supersede-2", {})
      })
      await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
      expect(tracker!.getActiveCount()).toBe(peakSubscribers - 1)

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(await screen.findByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([{ token: "example-supersede-2", password: ACCEPTED_PASSWORD }])
    } finally {
      if (!olderMigration.isSettled()) {
        olderMigration.resolve()
        await olderMigration.promise
      }
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("unsubscribes its history listener on unmount after a same-key hash update cleared the effect cleanup", async () => {
    const migrationDeferred = createDeferred()
    let tracker: ReturnType<typeof trackHistorySubscribers> | undefined
    let navigateStarted = false

    const mounted = await mountBrowserResetRoute("/reset?token=example-samekey-unmount", {
      beforeRender: (candidate) => {
        tracker = trackHistorySubscribers(candidate.history)
        vi.spyOn(candidate, "navigate").mockImplementation(() => {
          navigateStarted = true
          return migrationDeferred.promise
        })
      },
    })

    try {
      await waitFor(() => expect(navigateStarted).toBe(true))
      expect(tracker!.getActiveCount()).toBeGreaterThanOrEqual(1)
      const sourceState = readStateRecord(mounted.router.history.location.state)

      act(() => {
        window.history.replaceState(
          sourceState,
          "",
          "/reset?token=example-samekey-unmount#anchor-section"
        )
      })
      await waitFor(() => expect(mounted.router.state.location.hash).toBe("anchor-section"))

      await act(async () => {
        cleanup()
      })
      await waitFor(() => expect(tracker!.getActiveCount()).toBe(0))
    } finally {
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
      mounted.restoreBrowserHistory()
    }
  })

  it("keeps a deferred legacy migration alive across StrictMode replay without restarting it", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const capturedNavigations: Array<{
      options: ResetNavigateOptions
      deferred: ReturnType<typeof createDeferred>
    }> = []
    let realNavigate: ResetTestRouter["navigate"] | undefined

    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset?token=example-strict-deferred",
      {
        strictMode: true,
        beforeRender: (candidate) => {
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            const deferred = createDeferred()
            capturedNavigations.push({ options, deferred })
            return deferred.promise
          })
        },
      }
    )

    try {
      await waitFor(() => expect(capturedNavigations.length).toBeGreaterThanOrEqual(1))
      await act(async () => {})

      const firstNavigation = capturedNavigations[0]!
      await act(async () => {
        await realNavigate!(firstNavigation.options)
        firstNavigation.deferred.resolve()
        await firstNavigation.deferred.promise
      })

      await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
      expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(await screen.findByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([{ token: "example-strict-deferred", password: ACCEPTED_PASSWORD }])
    } finally {
      for (const entry of capturedNavigations) {
        if (!entry.deferred.isSettled()) {
          entry.deferred.resolve()
          await entry.deferred.promise
        }
      }
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it.each([
    { label: "missing migration marker", mode: "marker" as const },
    { label: "mismatched history index", mode: "index" as const },
    { label: "mismatched pathname", mode: "pathname" as const },
  ])(
    "rejects a captured migrating token while navigation is pending when $label changes on the same target key",
    async ({ mode }) => {
      mockBreachRange()
      const payloads: unknown[] = []
      server.use(
        http.post("*/password/reset", async ({ request }) => {
          payloads.push(await request.json())
          return HttpResponse.json({ ok: true })
        })
      )

      const migrationDeferred = createDeferred()
      let migrationOptions: unknown
      const mounted = await mountBrowserResetRoute("/reset?token=example-tamper-token", {
        beforeRender: (candidate) => {
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            migrationOptions = options
            return migrationDeferred.promise
          })
        },
      })

      try {
        await waitFor(() => expect(migrationOptions).toBeDefined())
        const sourceState = readStateRecord(mounted.router.history.location.state)
        const sourceIndex = sourceState.__TSR_index
        if (typeof sourceIndex !== "number") {
          throw new Error("Expected numeric __TSR_index on source history state")
        }
        const targetState: Record<string, unknown> = {
          ...invokeStateUpdater(migrationOptions, sourceState),
          key: "bound-target-key",
          __TSR_key: "bound-target-key",
        }

        act(() => {
          window.history.replaceState(targetState, "", "/reset")
        })
        await waitFor(() =>
          expect(mounted.router.state.location.search).not.toHaveProperty("token")
        )
        expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()

        const tamperedState: Record<string, unknown> = { ...targetState }
        let tamperedUrl = "/reset"
        if (mode === "marker") delete tamperedState.__resetPasswordMigration
        if (mode === "index") tamperedState.__TSR_index = sourceIndex + 1
        if (mode === "pathname") tamperedUrl = "/other-reset"

        act(() => {
          window.history.replaceState(tamperedState, "", tamperedUrl)
        })

        expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
        const user = userEvent.setup()
        await submitPasswordsWithUser(user)
        expect(payloads).toEqual([])
      } finally {
        mounted.restoreBrowserHistory()
        if (!migrationDeferred.isSettled()) {
          migrationDeferred.resolve()
          await migrationDeferred.promise
        }
      }
    }
  )

  it("refuses a captured migrating token while navigation is pending when source history index is absent", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const migrationDeferred = createDeferred()
    let migrationOptions: unknown
    const mounted = await mountBrowserResetRoute("/reset?token=example-noindex-token", {
      initialState: { key: "noindex-source-key" },
      beforeRender: (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          migrationOptions = options
          return migrationDeferred.promise
        })
      },
    })

    try {
      await waitFor(() => expect(migrationOptions).toBeDefined())
      const sourceState = readStateRecord(mounted.router.history.location.state)
      expect(sourceState.__TSR_index).toBeUndefined()

      const targetState = {
        ...invokeStateUpdater(migrationOptions, sourceState),
        key: "noindex-target-key",
        __TSR_key: "noindex-target-key",
      }
      act(() => {
        window.history.replaceState(targetState, "", "/reset")
      })

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(payloads).toEqual([])
    } finally {
      mounted.restoreBrowserHistory()
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
    }
  })

  it("refuses to reuse a captured token when the same history entry carries a different query token", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const migrationDeferred = createDeferred()
    let navigateStarted = false
    const mounted = await mountBrowserResetRoute("/reset?token=example-original-query", {
      beforeRender: (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation(() => {
          navigateStarted = true
          return migrationDeferred.promise
        })
      },
    })

    try {
      await waitFor(() => expect(navigateStarted).toBe(true))
      expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()
      const sourceState = readStateRecord(mounted.router.history.location.state)

      act(() => {
        window.history.replaceState(sourceState, "", "/reset?token=example-conflicting-query")
      })

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(payloads).toEqual([])
    } finally {
      mounted.restoreBrowserHistory()
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
    }
  })

  it("expires a captured legacy token synchronously without arming a timer when remaining TTL is exactly zero", async () => {
    const startTime = 1_800_000_000_000
    vi.useFakeTimers({
      now: startTime,
      toFake: ["setTimeout", "clearTimeout", "Date"],
    })
    const migrationDeferred = createDeferred()
    let navigateStarted = false

    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset?token=example-zero-ttl-token",
      {
        beforeRender: (candidate) => {
          vi.spyOn(candidate, "navigate").mockImplementation(() => {
            navigateStarted = true
            vi.setSystemTime(startTime + RESET_TOKEN_TTL_MS)
            return migrationDeferred.promise
          })
        },
      }
    )

    try {
      expect(navigateStarted).toBe(true)
      expect(screen.getByText("The reset link is invalid.")).toBeInTheDocument()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      cleanup()
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("rejects a replacement carrying the migration marker from an earlier superseded migration", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const firstDeferred = createDeferred()
    const secondDeferred = createDeferred()
    let firstOptions: unknown
    let secondStarted = false
    let callCount = 0

    const mounted = await mountBrowserResetRoute("/reset?token=example-marker-first", {
      beforeRender: (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          callCount += 1
          if (callCount === 1) {
            firstOptions = options
            return firstDeferred.promise
          }
          secondStarted = true
          return secondDeferred.promise
        })
      },
    })

    try {
      await waitFor(() => expect(firstOptions).toBeDefined())

      await act(async () => {
        mounted.router.history.push("/reset?token=example-marker-second", {})
      })
      await waitFor(() => expect(secondStarted).toBe(true))

      const secondSourceState = readStateRecord(mounted.router.history.location.state)
      const staleReplacementState = {
        ...invokeStateUpdater(firstOptions, secondSourceState),
        key: "stale-marker-target",
        __TSR_key: "stale-marker-target",
      }

      act(() => {
        window.history.replaceState(staleReplacementState, "", "/reset")
      })
      await waitFor(() => expect(mounted.router.state.location.search).not.toHaveProperty("token"))

      await act(async () => {
        secondDeferred.resolve()
        await secondDeferred.promise
      })

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(payloads).toEqual([])
    } finally {
      if (!firstDeferred.isSettled()) {
        firstDeferred.resolve()
        await firstDeferred.promise
      }
      if (!secondDeferred.isSettled()) {
        secondDeferred.resolve()
        await secondDeferred.promise
      }
      mounted.restoreBrowserHistory()
    }
  })

  it("ignores an older superseded migration resolving while a newer migration is still in flight", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const olderDeferred = createDeferred()
    const newerDeferred = createDeferred()
    let newerOptions: ResetNavigateOptions | undefined
    let realNavigate: ResetTestRouter["navigate"] | undefined
    let callCount = 0

    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset?token=example-older-inflight",
      {
        beforeRender: (candidate) => {
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            callCount += 1
            if (callCount === 1) return olderDeferred.promise
            newerOptions = options
            return newerDeferred.promise
          })
        },
      }
    )

    try {
      await waitFor(() => expect(callCount).toBe(1))
      await act(async () => {
        router.history.push("/reset?token=example-newer-inflight", {})
      })
      await waitFor(() => expect(newerOptions).toBeDefined())

      await act(async () => {
        olderDeferred.resolve()
        await olderDeferred.promise
      })

      await act(async () => {
        await realNavigate!(newerOptions!)
        newerDeferred.resolve()
        await newerDeferred.promise
      })

      await waitFor(() => expect(router.state.location.search).not.toHaveProperty("token"))
      expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(await screen.findByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([{ token: "example-newer-inflight", password: ACCEPTED_PASSWORD }])
    } finally {
      if (!olderDeferred.isSettled()) {
        olderDeferred.resolve()
        await olderDeferred.promise
      }
      if (!newerDeferred.isSettled()) {
        newerDeferred.resolve()
        await newerDeferred.promise
      }
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("captures a valid transit fragment token while its replacement is still pending", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const migrationDeferred = createDeferred()
    let navigateCalls = 0
    let realNavigate: ResetTestRouter["navigate"] | undefined

    const { router, queryClient } = await mountMemoryResetRoute(
      "/reset#legacy-token=example-transit-pending",
      {
        beforeRender: (candidate) => {
          realNavigate = candidate.navigate.bind(candidate)
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            navigateCalls += 1
            if (navigateCalls === 1) return migrationDeferred.promise
            return realNavigate!(options)
          })
        },
      }
    )

    try {
      await waitFor(() => expect(navigateCalls).toBe(1))
      expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(await screen.findByText("Password updated")).toBeInTheDocument()
      expect(payloads).toEqual([{ token: "example-transit-pending", password: ACCEPTED_PASSWORD }])
    } finally {
      cleanup()
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
      router.history.destroy()
      queryClient.clear()
    }
  })

  it("forgets both cached and captured tokens for the current entry when a malformed transit fragment arrives", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    let blockNextMigration = false
    const malformedDeferred = createDeferred()
    let realNavigate: ResetTestRouter["navigate"] | undefined

    const mounted = await mountBrowserResetRoute("/reset?token=example-before-malformed", {
      beforeRender: (candidate) => {
        realNavigate = candidate.navigate.bind(candidate)
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          if (blockNextMigration) return malformedDeferred.promise
          return realNavigate!(options)
        })
      },
    })

    try {
      await waitFor(() => expect(mounted.router.state.location.search).not.toHaveProperty("token"))
      expect(screen.queryByText("The reset link is invalid.")).not.toBeInTheDocument()

      const cleanState = readStateRecord(mounted.router.history.location.state)
      blockNextMigration = true

      act(() => {
        window.history.replaceState(cleanState, "", "/reset#legacy-token=")
      })
      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()

      act(() => {
        window.history.replaceState(cleanState, "", "/reset")
      })
      await waitFor(() => expect(mounted.router.state.location.hash).toBe(""))
      expect(screen.getByText("The reset link is invalid.")).toBeInTheDocument()

      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(payloads).toEqual([])
    } finally {
      mounted.restoreBrowserHistory()
      if (!malformedDeferred.isSettled()) {
        malformedDeferred.resolve()
        await malformedDeferred.promise
      }
    }
  })

  it("does not capture a transit token into component state when a canonical fragment token is present", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const migrationDeferred = createDeferred()
    let navigateStarted = false
    const mounted = await mountBrowserResetRoute(
      "/reset#token=example-canonical-token&legacy-token=example-ignored-transit",
      {
        beforeRender: (candidate) => {
          vi.spyOn(candidate, "navigate").mockImplementation(() => {
            navigateStarted = true
            return migrationDeferred.promise
          })
        },
      }
    )

    try {
      await waitFor(() => expect(navigateStarted).toBe(true))
      const sourceState = readStateRecord(mounted.router.history.location.state)

      act(() => {
        window.history.replaceState(sourceState, "", "/reset")
      })
      await waitFor(() => expect(mounted.router.state.location.hash).toBe(""))

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(payloads).toEqual([])
    } finally {
      mounted.restoreBrowserHistory()
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
    }
  })

  it("rejects a PUSH history action even when it carries matching path, marker, and index", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const migrationDeferred = createDeferred()
    let migrationOptions: unknown
    const mounted = await mountBrowserResetRoute("/reset?token=example-push-rejected", {
      beforeRender: (candidate) => {
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          migrationOptions = options
          return migrationDeferred.promise
        })
      },
    })

    try {
      await waitFor(() => expect(migrationOptions).toBeDefined())
      const sourceState = readStateRecord(mounted.router.history.location.state)
      const pushedState = {
        ...invokeStateUpdater(migrationOptions, sourceState),
        key: "pushed-target-key",
        __TSR_key: "pushed-target-key",
        __TSR_index: sourceState.__TSR_index,
      }

      act(() => {
        window.history.pushState(pushedState, "", "/reset")
      })
      await waitFor(() => expect(mounted.router.state.location.search).not.toHaveProperty("token"))

      await act(async () => {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      })

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(payloads).toEqual([])
    } finally {
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
      mounted.restoreBrowserHistory()
    }
  })

  it.each([
    { label: "wrong pathname", kind: "pathname" as const },
    { label: "wrong migration marker", kind: "marker" as const },
    { label: "wrong history index", kind: "index" as const },
  ])(
    "invalidates a pending migration when a replacement has $label even if a later replacement fixes it on the same key",
    async ({ kind }) => {
      mockBreachRange()
      const payloads: unknown[] = []
      server.use(
        http.post("*/password/reset", async ({ request }) => {
          payloads.push(await request.json())
          return HttpResponse.json({ ok: true })
        })
      )

      const migrationDeferred = createDeferred()
      let migrationOptions: unknown
      const mounted = await mountBrowserResetRoute("/reset?token=example-subscriber-filter", {
        beforeRender: (candidate) => {
          vi.spyOn(candidate, "navigate").mockImplementation((options) => {
            migrationOptions = options
            return migrationDeferred.promise
          })
        },
      })

      try {
        await waitFor(() => expect(migrationOptions).toBeDefined())
        const sourceState = readStateRecord(mounted.router.history.location.state)
        const sourceIndex = sourceState.__TSR_index
        if (typeof sourceIndex !== "number") {
          throw new Error("Expected numeric __TSR_index on source history state")
        }

        const validTargetState: Record<string, unknown> = {
          ...invokeStateUpdater(migrationOptions, sourceState),
          key: "reused-filter-key",
          __TSR_key: "reused-filter-key",
          __TSR_index: sourceIndex,
        }
        const invalidState: Record<string, unknown> = { ...validTargetState }
        let invalidUrl = "/reset"
        if (kind === "pathname") invalidUrl = "/other-reset"
        if (kind === "marker") {
          const migrationMarkerKey = "__resetPasswordMigration" as const
          invalidState[migrationMarkerKey] = ["wrong", "migration", "id"].join("-")
        }
        if (kind === "index") invalidState.__TSR_index = sourceIndex + 1

        act(() => {
          window.history.replaceState(invalidState, "", invalidUrl)
        })
        await waitFor(() =>
          expect(readEntryKey(mounted.router.state.location.state)).toBe("reused-filter-key")
        )

        act(() => {
          window.history.replaceState(validTargetState, "", "/reset")
        })
        await waitFor(() => expect(mounted.router.state.location.pathname).toBe("/reset"))

        await act(async () => {
          migrationDeferred.resolve()
          await migrationDeferred.promise
        })

        expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
        const user = userEvent.setup()
        await submitPasswordsWithUser(user)
        expect(payloads).toEqual([])
      } finally {
        if (!migrationDeferred.isSettled()) {
          migrationDeferred.resolve()
          await migrationDeferred.promise
        }
        mounted.restoreBrowserHistory()
      }
    }
  )

  it("ignores a history replacement fired while the component is unmounted during StrictMode cleanup", async () => {
    mockBreachRange()
    const payloads: unknown[] = []
    server.use(
      http.post("*/password/reset", async ({ request }) => {
        payloads.push(await request.json())
        return HttpResponse.json({ ok: true })
      })
    )

    const migrationDeferred = createDeferred()
    let migrationOptions: unknown
    let sourceStateSnapshot: Record<string, unknown> | undefined
    let triggeredOnce = false

    function CleanupHistoryReplacer() {
      useEffect(() => {
        return () => {
          if (triggeredOnce || !migrationOptions || !sourceStateSnapshot) return
          triggeredOnce = true
          const replacementState = {
            ...invokeStateUpdater(migrationOptions, sourceStateSnapshot),
            key: "strict-cleanup-target",
            __TSR_key: "strict-cleanup-target",
          }
          window.history.replaceState(replacementState, "", "/reset")
        }
      }, [])
      return null
    }

    const mounted = await mountBrowserResetRoute("/reset?token=example-strict-unmounted-replace", {
      strictMode: true,
      sibling: <CleanupHistoryReplacer />,
      beforeRender: (candidate) => {
        sourceStateSnapshot = readStateRecord(candidate.history.location.state)
        vi.spyOn(candidate, "navigate").mockImplementation((options) => {
          migrationOptions = options
          return migrationDeferred.promise
        })
      },
    })

    try {
      await waitFor(() => expect(triggeredOnce).toBe(true))
      expect(mounted.history.location.pathname).toBe("/reset")
      expect(mounted.history.location.search).toBe("")
      await act(async () => {
        await mounted.router.load()
      })
      expect(mounted.router.state.location.search).not.toHaveProperty("token")

      await act(async () => {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      })

      expect(await screen.findByText("The reset link is invalid.")).toBeInTheDocument()
      const user = userEvent.setup()
      await submitPasswordsWithUser(user)
      expect(payloads).toEqual([])
    } finally {
      mounted.restoreBrowserHistory()
      if (!migrationDeferred.isSettled()) {
        migrationDeferred.resolve()
        await migrationDeferred.promise
      }
    }
  })

  it("preserves the rejected migration marker across Activity hide and reveal instead of retrying the same entry", async () => {
    let callCount = 0
    const router = createRouter({
      routeTree: createStandardResetRouteTree(),
      history: createMemoryHistory({
        initialEntries: ["/previous", "/reset?token=example-activity-rejected"],
      }),
    })
    await router.load()
    const realNavigate = router.navigate.bind(router)
    vi.spyOn(router, "navigate").mockImplementation((options) => {
      callCount += 1
      if (callCount === 1) return Promise.reject(new Error("initial migration rejected"))
      return realNavigate(options)
    })
    await router.load()

    const queryClient = createTestQueryClient()
    const buildTree = (mode: "visible" | "hidden") => (
      <QueryClientProvider client={queryClient}>
        <LanguageProvider>
          <LazyMotion features={domAnimation}>
            <AppShellProvider>
              <Activity mode={mode}>
                <RouterProvider router={router} />
              </Activity>
            </AppShellProvider>
          </LazyMotion>
        </LanguageProvider>
      </QueryClientProvider>
    )

    const view = render(buildTree("visible"))
    try {
      await waitFor(() => expect(callCount).toBe(1))
      expect(router.state.location.search).toHaveProperty("token", "example-activity-rejected")

      await act(async () => {
        view.rerender(buildTree("hidden"))
      })

      await act(async () => {
        view.rerender(buildTree("visible"))
      })

      expect(callCount).toBe(1)
      expect(router.state.location.search).toHaveProperty("token", "example-activity-rejected")
    } finally {
      cleanup()
      router.history.destroy()
      queryClient.clear()
    }
  })
})
